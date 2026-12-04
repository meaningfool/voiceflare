import assert from "node:assert/strict";
import { test } from "vitest";
import { conversationInputSamples } from "./api/inputSamples.testing.ts";
import { startFromCatalog, type DesignInput } from "../catalog.ts";
import { cascadeExecution } from "../executions/cascade/performer.ts";
import { strictProblems, type AnyCapability } from "../capabilities/capability.ts";
import { fakeExecution } from "../executions/contract/fakeExecution.testing.ts";
import { startRun } from "../run/start.ts";
import type { Design, DesignEvent } from "./api/design.ts";
import { designHarness } from "./api/harness.testing.ts";
import { goodbyeDesign } from "./goodbye/design.ts";
import { originalDesign } from "./original/design.ts";
import { questionsDesign } from "./questions/design.ts";

type Json = DesignInput;

function sampleOf(contract: string): Json {
  const found = conversationInputSamples[contract];

  if (found === undefined) throw new Error(`no sample for ${contract}`);

  return found;
}

const original = sampleOf("original-interview-input/v1");
const goodbye = sampleOf("goodbye-interview-input/v1");
const questions = sampleOf("questions-interview-input/v1");

/** A copy of a JSON object with the value at a path set, or removed when the value is absent. */
function edited(value: Json, path: readonly string[], replacement?: Json): Json {
  const [key, ...rest] = path;

  if (key === undefined) return replacement ?? null;

  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`no object at ${key}`);
  const { [key]: current, ...others } = value;

  if (rest.length === 0 && replacement === undefined) return others;

  return { ...others, [key]: edited(current ?? {}, rest, replacement) };
}

/** Variants of a valid input: each keeps or breaks what a decoder may check. */
function variants(valid: Json): readonly Json[] {
  return [
    valid,
    edited(valid, ["extra"], "<extra>"),
    edited(valid, ["contract"], "other-interview-input/v2"),
    edited(valid, ["interviewingDurationMs"], 0),
    edited(valid, ["interviewingDurationMs"], 1.5),
    edited(valid, ["interviewingDurationMs"], Number.MAX_SAFE_INTEGER + 2),
    edited(valid, ["maximumClosingDurationMs"]),
    edited(valid, ["goodbye"], { closingSentence: "   " }),
    edited(valid, ["goodbye"], { closingSentence: "<sentence>", tone: "<extra>" }),
    edited(valid, ["interviewing"]),
    edited(valid, ["interviewing", "toolDescriptions", "finish_interview"], ""),
    null,
  ];
}

function questionsVariants(): readonly Json[] {
  const question: Json = {
    instructions: { kind: "literal", text: "<question>" },
    toolDescriptions: { next_question: "<next>", finish_interview: "<finish>" },
  };

  return [
    edited(questions, ["questions"], []),
    edited(
      questions,
      ["questions"],
      Array.from({ length: 16 }, () => question),
    ),
    edited(
      questions,
      ["questions"],
      Array.from({ length: 17 }, () => question),
    ),
    edited(questions, ["questions"], [edited(question, ["toolDescriptions", "finish_interview"])]),
  ];
}

function originalVariants(): readonly Json[] {
  const prompt = (reference: Json, supplementalText: Json): Json =>
    edited(original, ["interviewing", "instructions"], {
      kind: "provider_prompt",
      reference,
      supplementalText,
    });

  return [
    prompt({ id: "<prompt>" }, ""),
    prompt({ id: "<prompt>", version: "2", variables: { name: "<name>", n: 1, on: true } }, "<s>"),
    prompt({ id: "<prompt>", variables: { nested: { no: true } } }, ""),
    prompt({ id: " " }, ""),
    prompt({ id: "<prompt>", extra: true }, ""),
  ];
}

/**
 * Which of the variants above package 7's input decoders accepted
 * (`decodeGoodbyeInterviewInput`, `decodeQuestionsInterviewInput` and
 * `decodeOriginalInterviewInput` in `worker/conversations/`), in order: read from the decoders
 * before the switch-over deleted them (#1080).
 */
const package7Accepted = {
  goodbye: [true, false, false, false, false, false, false, false, false, false, false, false],
  questions: [
    true,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    true,
    false,
    false,
    false,
    true,
    false,
    false,
  ],
  originalLiteral: [
    true,
    false,
    false,
    false,
    false,
    false,
    true,
    false,
    false,
    false,
    false,
    false,
  ],
  originalPrompts: [true, true, false, false, false],
} as const;

function acceptedByDesign<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  inputs: readonly Json[],
): boolean[] {
  return inputs.map((input) => strictProblems(design.input.schema, input, "input").length === 0);
}

test("D11 · Goodbye's and Questions' input contracts accept exactly what package 7's decoders accept", () => {
  const goodbyeInputs = variants(goodbye);
  const questionsInputs = [...variants(questions), ...questionsVariants()];

  const cases = [
    {
      name: "goodbye",
      ours: acceptedByDesign(goodbyeDesign, goodbyeInputs),
      theirs: package7Accepted.goodbye,
    },
    {
      name: "questions",
      ours: acceptedByDesign(questionsDesign, questionsInputs),
      theirs: package7Accepted.questions,
    },
  ];

  for (const { name, ours, theirs } of cases) {
    assert.deepEqual(ours, theirs, name);
    // The samples are accepted, and the variants include refusals.
    assert.equal(theirs[0], true);
    assert.equal(theirs.includes(false), true);
  }
});

function toolCall(name: string): DesignEvent {
  return { source: "driver", kind: "tool_call", callId: "call", name, outputId: "out", step: "" };
}

const timeLimit: DesignEvent = { source: "clock", kind: "time_limit" };

test("D17 · Questions: next_question moves on and the move wins; on the last question it moves nowhere and the reply carries on", () => {
  const harness = designHarness(questionsDesign, questions);
  assert.equal(harness.view().stepLabel, "question-1");
  const moved = harness.on(toolCall("next_question"));
  const atLast = harness.on(toolCall("next_question"));

  assert.deepEqual(moved.proposal, {
    kind: "moves",
    moves: [{ kind: "speak", source: { kind: "model" }, inFlight: "cut" }],
  });
  assert.deepEqual(
    [moved.view.stepLabel, moved.view.instructions],
    ["question-2", "Sample second question instructions."],
  );
  assert.deepEqual(atLast, { proposal: { kind: "moves", moves: [] }, view: moved.view });
});

test("D6 · the time limit: Original closes with no farewell; Goodbye and Questions close with the closing sentence", () => {
  const answers = [
    designHarness(originalDesign, original).on(timeLimit).proposal,
    designHarness(goodbyeDesign, goodbye).on(timeLimit).proposal,
    designHarness(questionsDesign, questions).on(timeLimit).proposal,
  ];

  const sentence = { kind: "sentence", text: "Thank you. Goodbye." };

  assert.deepEqual(answers, [
    { kind: "request", request: { kind: "close", farewell: { kind: "none" } } },
    { kind: "request", request: { kind: "close", farewell: sentence } },
    { kind: "request", request: { kind: "close", farewell: sentence } },
  ]);
});

test("D5 · finish_interview: Original closes with no farewell; Goodbye and Questions close with the sentence", () => {
  const answers = [
    designHarness(originalDesign, original).on(toolCall("finish_interview")).proposal,
    designHarness(goodbyeDesign, goodbye).on(toolCall("finish_interview")).proposal,
    designHarness(questionsDesign, questions).on(toolCall("finish_interview")).proposal,
  ];

  const sentence = { kind: "sentence", text: "Thank you. Goodbye." };

  assert.deepEqual(
    answers.map((answer) => (answer.kind === "request" ? answer.request : answer)),
    [
      { kind: "close", farewell: { kind: "none" } },
      { kind: "close", farewell: sentence },
      { kind: "close", farewell: sentence },
    ],
  );
});

test("D11 · Original's maximum closing duration is optional and, when given, a positive whole number of milliseconds, as Goodbye's is", () => {
  const withCap = (value: Json) => edited(original, ["maximumClosingDurationMs"], value);

  assert.deepEqual(
    acceptedByDesign(originalDesign, [
      original,
      withCap(12_000),
      withCap(0),
      withCap(-1),
      withCap(1.5),
      withCap(Number.MAX_SAFE_INTEGER + 2),
      withCap("12000"),
      withCap(null),
    ]),
    [true, true, false, false, false, false, false, false],
  );
});

test("D24 · Original takes literal instructions only: package 7's literal inputs are accepted as its decoder accepts them, its provider-prompt inputs refused", () => {
  const literal = variants(original);
  const prompts = originalVariants();

  assert.deepEqual(acceptedByDesign(originalDesign, literal), package7Accepted.originalLiteral);
  // Package 7 accepted some of these; Original refuses every one, and a Run never starts.
  assert.equal(package7Accepted.originalPrompts.length, prompts.length);
  assert.deepEqual(
    acceptedByDesign(originalDesign, prompts),
    prompts.map(() => false),
  );
  const [withPrompt] = prompts;
  assert.equal(
    startRun({ design: originalDesign, execution: cascadeExecution, input: withPrompt, now: 0 })
      .kind,
    "refused",
  );
});

test("D11 · the catalog starts a design by its input's contract, only on an execution it lists", () => {
  const onListed = startFromCatalog(cascadeExecution, "questions-interview-input/v1", questions, 0);
  const onUnlisted = startFromCatalog(fakeExecution, "questions-interview-input/v1", questions, 0);

  assert.equal(onListed.kind, "started");
  assert.deepEqual(onUnlisted, {
    kind: "refused",
    cause: "catalog",
    contract: "questions-interview-input/v1",
  });
});
