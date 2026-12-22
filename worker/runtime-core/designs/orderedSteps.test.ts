/**
 * Ordered steps as the pure design it is, through the Design test harness, which checks each
 * proposal and view as a Run does (`api/harness.testing.ts`): its strict input contract, its
 * opening and views, and every turn decision, deterministic or observed, with the record each
 * logs. The texts are the Runtime's own samples, which no model receives.
 */
import { describe, expect, it, test } from "vitest";
import { capabilitiesOf, startFromCatalog, type DesignInput } from "../catalog.ts";
import { cascadeExecution } from "../executions/cascade/performer.ts";
import { geminiLiveExecution } from "../executions/geminiLive/performer.ts";
import { realtimeExecution } from "../executions/realtime/performer.ts";
import { defaultRealtimeSettings } from "../run/realtime.testing.ts";
import { Schema } from "effect";
import type { DesignEvent, ObservationAnswer } from "./api/design.ts";
import { designHarness } from "./api/harness.testing.ts";
import { orderedSteps, sampleFarewell, withFarewell } from "./api/inputSamples.testing.ts";
import { strictProblems } from "./api/strict.ts";
import { orderedStepsDesign } from "./orderedSteps/design.ts";

type Json = DesignInput;

/** A copy of a JSON object with the value at a key set, or removed when the value is absent. */
function edited(value: Json, key: string, replacement?: Json): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`no object for ${key}`);
  const others = Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

  return replacement === undefined ? others : { ...others, [key]: replacement };
}

/** The sample with its steps replaced. */
const withSteps = (...steps: readonly Json[]): Json => edited(orderedSteps, "steps", [...steps]);

/** A step's fields besides its id and instructions. */
type StepFields = Readonly<Record<string, Json>>;

const step = (id: string, extra: StepFields = {}): Json => ({
  id,
  instructions: `<${id}>`,
  ...extra,
});

function accepted(input: Json): boolean {
  return strictProblems(orderedStepsDesign.input.schema, input, "input").length === 0;
}

/** A flow with no question described at its level. */
const undescribed = edited(
  edited(orderedSteps, "stepCompleteDescription"),
  "wantsToStopDescription",
);

/** Inputs of `ordered-steps-input/v1` and their expected acceptance, valid ones first. */
const contractCases: readonly (readonly [string, Json, boolean])[] = [
  ["the sample", orderedSteps, true],
  [
    "one step and nothing optional",
    { contract: "ordered-steps-input/v1", durationMs: 1, steps: [step("only")] },
    true,
  ],
  [
    "a step that overrides both descriptions",
    withSteps(
      step("a", { maxTurns: 3, stepCompleteDescription: "<own>", wantsToStopDescription: "<own>" }),
    ),
    true,
  ],
  [
    "single-turn steps without any description",
    edited(undescribed, "steps", [step("a"), step("b", { maxTurns: 1 })]),
    true,
  ],
  [
    "a multi-turn step described by itself alone",
    edited(undescribed, "steps", [step("a", { maxTurns: 2, stepCompleteDescription: "<own>" })]),
    true,
  ],
  ["a closing cap", edited(orderedSteps, "maximumClosingDurationMs", 12_000), true],
  ["no steps", withSteps(), false],
  ["no steps field", edited(orderedSteps, "steps"), false],
  ["duplicate step ids", withSteps(step("a"), step("a")), false],
  ["a blank step id", withSteps({ id: "", instructions: "<a>" }), false],
  ["a step id of spaces", withSteps({ id: "  ", instructions: "<a>" }), false],
  ["an untrimmed step id", withSteps({ id: " a", instructions: "<a>" }), false],
  ["a step id with a trailing space", withSteps({ id: "a ", instructions: "<a>" }), false],
  ["the closing's label as a step id", withSteps(step("closing")), false],
  ["blank step instructions", withSteps({ id: "a", instructions: "  " }), false],
  ["no step instructions", withSteps({ id: "a" }), false],
  ["blank shared instructions", edited(orderedSteps, "instructions", " "), false],
  [
    "a blank flow step-complete description",
    edited(orderedSteps, "stepCompleteDescription", ""),
    false,
  ],
  [
    "a blank flow wants-to-stop description",
    edited(orderedSteps, "wantsToStopDescription", " "),
    false,
  ],
  ["a blank step description", withSteps(step("a", { stepCompleteDescription: " " })), false],
  [
    "a blank step wants-to-stop description",
    withSteps(step("a", { wantsToStopDescription: "" })),
    false,
  ],
  ["a blank farewell", edited(orderedSteps, "farewell", " "), false],
  ["an excess property", edited(orderedSteps, "extra", "<extra>"), false],
  ["an excess step property", withSteps(step("a", { verbatim: "<words>" })), false],
  ["a decision field", edited(orderedSteps, "decision", { instructions: "<judge>" }), false],
  ["a zero maxTurns", withSteps(step("a", { maxTurns: 0 })), false],
  ["a negative maxTurns", withSteps(step("a", { maxTurns: -1 })), false],
  ["a fractional maxTurns", withSteps(step("a", { maxTurns: 1.5 })), false],
  ["an unsafe maxTurns", withSteps(step("a", { maxTurns: Number.MAX_SAFE_INTEGER + 2 })), false],
  ["maxTurns as text", withSteps(step("a", { maxTurns: "2" })), false],
  ["another word than unbounded", withSteps(step("a", { maxTurns: "forever" })), false],
  [
    "a multi-turn step with no step-complete description anywhere",
    edited(undescribed, "steps", [step("a", { maxTurns: 2 })]),
    false,
  ],
  [
    "an unbounded step with no step-complete description anywhere",
    edited(undescribed, "steps", [step("a", { maxTurns: "unbounded" })]),
    false,
  ],
  [
    "a multi-turn step with only a wants-to-stop description",
    edited(undescribed, "steps", [step("a", { maxTurns: 2, wantsToStopDescription: "<own>" })]),
    false,
  ],
  ["no duration", edited(orderedSteps, "durationMs"), false],
  ["a zero duration", edited(orderedSteps, "durationMs", 0), false],
  ["a fractional duration", edited(orderedSteps, "durationMs", 1.5), false],
  ["a zero closing cap", edited(orderedSteps, "maximumClosingDurationMs", 0), false],
  ["another contract's name", edited(orderedSteps, "contract", "provider-led-input/v1"), false],
  ["a provider-led input", withFarewell, false],
  ["no object", null, false],
];

test("ordered steps' input contract is strict: non-empty unique trimmed step ids that are never closing, non-blank texts, positive whole numbers or unbounded, a step-complete description for every step that may take more than one turn, and no other field", () => {
  expect(
    Object.fromEntries(contractCases.map(([name, input]) => [name, accepted(input)])),
  ).toStrictEqual(Object.fromEntries(contractCases.map(([name, , expected]) => [name, expected])));
});

test("the catalog lists ordered steps on Cascade alone: it needs gated replies and observing, which Realtime and Gemini Live lack", () => {
  const started = (execution: Parameters<typeof startFromCatalog>[0]) =>
    startFromCatalog(execution, "ordered-steps-input/v1", orderedSteps, null, 0).kind;

  expect({
    cascade: started(cascadeExecution({ interruption: "not_allowed" })),
    realtime: started(realtimeExecution(defaultRealtimeSettings)),
    geminiLive: started(geminiLiveExecution({ interruption: "not_allowed" })),
    needs: capabilitiesOf("ordered-steps-input/v1"),
    providerLed: capabilitiesOf("provider-led-input/v1"),
    unlisted: capabilitiesOf("unlisted-input/v1"),
  }).toStrictEqual({
    cascade: "started",
    realtime: "refused",
    geminiLive: "refused",
    needs: { replies: "gated", observe: true },
    providerLed: { replies: "automatic", observe: false },
    unlisted: null,
  });
});

// Events, as the Run hands them over.

const textFinal = (text: string): DesignEvent => ({
  source: "driver",
  kind: "participant_text_final",
  step: "<step>",
  commitId: "<commit>",
  text,
});

const ended = (stepId: string, audioStarted = true): DesignEvent => ({
  source: "driver",
  kind: "output_ended",
  outputId: "<output>",
  step: stepId,
  text: "<prompt>",
  audioStarted,
});

const cut = (
  stepId: string,
  delivery: Partial<
    Readonly<{ started: boolean; heardMs: number; heardText: string; hasWordTimings: boolean }>
  > = {},
): DesignEvent => ({
  source: "execution",
  kind: "output_delivery_cut",
  outputId: "<output>",
  step: stepId,
  started: true,
  heardMs: 1_000,
  heardText: "<heard>",
  hasWordTimings: true,
  ...delivery,
});

const yes: ObservationAnswer = { kind: "boolean", value: true };
const no: ObservationAnswer = { kind: "boolean", value: false };

/** An observation's answers, by question. */
type Answers = Readonly<Record<string, ObservationAnswer>>;

const result = (observationId: string, answers: Answers): DesignEvent => ({
  source: "driver",
  kind: "observation_result",
  observationId,
  answers,
});

const speak = { kind: "moves", moves: [{ kind: "speak" }] } as const;
const nothing = { kind: "moves", moves: [] } as const;
const closeWithFarewell = {
  kind: "request",
  request: { kind: "close", farewell: { kind: "sentence", text: sampleFarewell } },
} as const;

const observe = (
  observationId: string,
  ...questions: readonly ("stepComplete" | "wantsToStop")[]
) => ({
  kind: "moves",
  moves: [
    {
      kind: "observe",
      observationId,
      questions: Object.fromEntries(
        questions.map((name) => [
          name,
          {
            kind: "boolean",
            description:
              name === "stepComplete"
                ? "Sample step complete description."
                : "Sample wants to stop description.",
          },
        ]),
      ),
    },
  ],
});

/** The sample's three steps: intro (one turn), topic (two) and open (unbounded). */
function started(input: Json = orderedSteps) {
  return designHarness(orderedStepsDesign, input);
}

type Harness = ReturnType<typeof started>;

/** The intro's prompt played to its end, delivered. */
function deliveredIntro(input: Json = orderedSteps): Harness {
  const harness = started(input);
  harness.on(ended("intro"));

  return harness;
}

/** The Run on topic, its prompt delivered: intro answered, nobody wanted to stop. */
function onTopic(): Harness {
  const harness = deliveredIntro();
  harness.on(textFinal("<answer>"));
  harness.on(result("observation-1", { wantsToStop: no }));
  harness.on(ended("topic"));

  return harness;
}

describe("the opening and the view", () => {
  it("opens on the first step with its prompt asked for, no tools, and the shared instructions ahead of the step's, a blank line between", () => {
    const harness = started();

    expect({ opening: harness.opening, view: harness.view() }).toStrictEqual({
      opening: [{ kind: "speak" }],
      view: {
        stepLabel: "intro",
        instructions: "Sample shared instructions.\n\nSample intro instructions.",
        tools: [],
      },
    });
  });

  it("gives the step's instructions alone when the input shares none", () => {
    expect(started(edited(orderedSteps, "instructions")).view().instructions).toBe(
      "Sample intro instructions.",
    );
  });

  it("declares gated replies and observing, the input's duration and its closing cap, 45 s without one", () => {
    const { declarations } = orderedStepsDesign;
    const input = Schema.decodeUnknownSync(orderedStepsDesign.input.schema)(orderedSteps);

    expect({
      replies: declarations.replies,
      observe: declarations.observe,
      timeLimitMs: declarations.timeLimitMs(input),
      closingAllowanceMs: declarations.closingAllowanceMs(input),
    }).toStrictEqual({
      replies: "gated",
      observe: true,
      timeLimitMs: 60_000,
      closingAllowanceMs: 45_000,
    });
  });
});

describe("a prompt the participant never heard", () => {
  const reasked = {
    proposal: speak,
    decision: { step: "intro", turn: 0, source: "deterministic", outcome: "reask_unheard" },
  };

  const answerAfter = (...events: readonly DesignEvent[]) => {
    const harness = started();

    for (const event of events) harness.on(event);
    const { proposal, decision } = harness.on(textFinal("<answer>"));

    return { proposal, decision };
  };

  it("is asked again on an answer, deterministically: no observation, no turn counted, no step moved", () => {
    const harness = started();
    const first = harness.on(textFinal("<answer>"));
    const second = harness.on(textFinal("<answer>"));

    expect(
      [first, second].map(({ proposal, decision, view }) => ({
        proposal,
        decision,
        step: view.stepLabel,
      })),
    ).toStrictEqual([
      { ...reasked, step: "intro" },
      { ...reasked, step: "intro" },
    ]);
  });

  it("stays unheard when its output ended with no audio, or ended on another step", () => {
    expect([answerAfter(ended("intro", false)), answerAfter(ended("topic"))]).toStrictEqual([
      reasked,
      reasked,
    ]);
  });

  it("stays unheard when cut before its audio started, under 500 ms in, or with word timings and no word heard", () => {
    expect([
      answerAfter(cut("intro", { started: false, heardMs: 0, heardText: "" })),
      answerAfter(cut("intro", { heardMs: 499 })),
      answerAfter(cut("intro", { heardText: " " })),
    ]).toStrictEqual([reasked, reasked, reasked]);
  });

  it("counts as delivered when cut 500 ms in with a word heard, or with no word timings at all", () => {
    expect([
      answerAfter(cut("intro", { heardMs: 500 })).proposal,
      answerAfter(cut("intro", { hasWordTimings: false, heardText: "" })).proposal,
    ]).toStrictEqual([
      observe("observation-1", "wantsToStop"),
      observe("observation-1", "wantsToStop"),
    ]);
  });
});

describe("deterministic rules, before any observation", () => {
  it("moves a one-turn step on at once when the participant may not stop early: speaks the next step, never asks", () => {
    const harness = deliveredIntro(edited(orderedSteps, "wantsToStopDescription"));
    const { proposal, decision, view } = harness.on(textFinal("<answer>"));

    expect({ proposal, decision, step: view.stepLabel }).toStrictEqual({
      proposal: speak,
      decision: { step: "intro", turn: 1, source: "deterministic", outcome: "advance" },
      step: "topic",
    });
  });

  it("asks only whether the participant wants to stop on a one-turn step that is not the last, when they may", () => {
    expect(deliveredIntro().on(textFinal("<answer>")).proposal).toStrictEqual(
      observe("observation-1", "wantsToStop"),
    );
  });

  it("finishes on the last step's last turn at once, with the farewell, never asking, even when the participant may stop early", () => {
    const input = withSteps(step("only"));
    const harness = started(input);
    harness.on(ended("only"));

    expect(harness.on(textFinal("<answer>"))).toMatchObject({
      proposal: closeWithFarewell,
      decision: { step: "only", turn: 1, source: "deterministic", outcome: "finish" },
    });
  });

  it("finishes with no farewell when the input has none", () => {
    const harness = started(edited(withSteps(step("only")), "farewell"));
    harness.on(ended("only"));

    expect(harness.on(textFinal("<answer>")).proposal).toStrictEqual({
      kind: "request",
      request: { kind: "close", farewell: { kind: "none" } },
    });
  });

  it("asks whether the step is complete, and whether the participant wants to stop, while turns are left; a step's own descriptions override the flow's", () => {
    const own = started(
      withSteps(
        step("a", {
          maxTurns: 2,
          stepCompleteDescription: "<own complete>",
          wantsToStopDescription: "<own stop>",
        }),
      ),
    );
    own.on(ended("a"));

    expect([
      onTopic().on(textFinal("<answer>")).proposal,
      own.on(textFinal("<answer>")).proposal,
    ]).toStrictEqual([
      observe("observation-2", "stepComplete", "wantsToStop"),
      {
        kind: "moves",
        moves: [
          {
            kind: "observe",
            observationId: "observation-1",
            questions: {
              stepComplete: { kind: "boolean", description: "<own complete>" },
              wantsToStop: { kind: "boolean", description: "<own stop>" },
            },
          },
        ],
      },
    ]);
  });

  it("asks only whether the step is complete when the participant may not stop early", () => {
    const harness = started(
      edited(edited(orderedSteps, "wantsToStopDescription"), "steps", [
        step("a", { maxTurns: "unbounded" }),
      ]),
    );
    harness.on(ended("a"));

    expect(harness.on(textFinal("<answer>")).proposal).toStrictEqual(
      observe("observation-1", "stepComplete"),
    );
  });
});

describe("observed transitions", () => {
  it("stays on a step its answers say is not complete: counts the turn and speaks; at its turn limit asks only about stopping, then moves on", () => {
    const harness = onTopic();
    harness.on(textFinal("<answer>"));
    const stayed = harness.on(result("observation-2", { stepComplete: no, wantsToStop: no }));
    const asked = harness.on(textFinal("<answer>"));
    const moved = harness.on(result("observation-3", { wantsToStop: no }));

    expect(
      [stayed, asked, moved].map(({ proposal, decision, view }) => ({
        proposal,
        decision,
        step: view.stepLabel,
      })),
    ).toStrictEqual([
      {
        proposal: speak,
        decision: {
          step: "topic",
          turn: 1,
          source: "observation",
          observations: { stepComplete: { value: false }, wantsToStop: { value: false } },
          outcome: "stay",
        },
        step: "topic",
      },
      { proposal: observe("observation-3", "wantsToStop"), decision: null, step: "topic" },
      {
        proposal: speak,
        decision: {
          step: "topic",
          turn: 2,
          source: "observation",
          observations: { wantsToStop: { value: false } },
          outcome: "advance",
        },
        step: "open",
      },
    ]);
  });

  it("moves on from a complete step, and finishes after the last one, with the farewell", () => {
    const harness = onTopic();
    harness.on(textFinal("<answer>"));
    const moved = harness.on(result("observation-2", { stepComplete: yes, wantsToStop: no }));
    harness.on(ended("open"));
    harness.on(textFinal("<answer>"));
    const finished = harness.on(result("observation-3", { stepComplete: yes, wantsToStop: no }));

    expect(
      [moved, finished].map(({ proposal, decision }) => ({
        proposal,
        outcome: decision?.outcome,
        step: decision?.step,
      })),
    ).toStrictEqual([
      { proposal: speak, outcome: "advance", step: "topic" },
      { proposal: closeWithFarewell, outcome: "finish", step: "open" },
    ]);
  });

  it("finishes with the farewell first when the participant wants to stop, whatever the step's completion, and keeps each probability of true", () => {
    const harness = onTopic();
    harness.on(textFinal("<answer>"));

    expect(
      harness.on(
        result("observation-2", {
          stepComplete: { kind: "boolean", value: false, probability: 0.25 },
          wantsToStop: { kind: "boolean", value: true, probability: 0.875 },
        }),
      ),
    ).toMatchObject({
      proposal: closeWithFarewell,
      decision: {
        step: "topic",
        turn: 1,
        source: "observation",
        observations: {
          stepComplete: { value: false, probability: 0.25 },
          wantsToStop: { value: true, probability: 0.875 },
        },
        outcome: "finish",
      },
    });
  });

  it("keeps an unbounded step for as many turns as its answers say it is not complete", () => {
    const harness = onTopic();
    harness.on(textFinal("<answer>"));
    harness.on(result("observation-2", { stepComplete: yes, wantsToStop: no }));
    harness.on(ended("open"));

    const turns = [3, 4, 5].map((observation) => {
      harness.on(textFinal("<answer>"));

      return harness.on(
        result(`observation-${String(observation)}`, { stepComplete: no, wantsToStop: no }),
      ).decision;
    });

    expect(turns.map((decision) => [decision?.turn, decision?.outcome])).toStrictEqual([
      [1, "stay"],
      [2, "stay"],
      [3, "stay"],
    ]);
  });

  it("ignores answers to an observation it no longer awaits", () => {
    const harness = onTopic();
    harness.on(textFinal("<answer>"));

    expect(
      [
        harness.on(result("observation-1", { stepComplete: yes, wantsToStop: yes })),
        harness.on(result("observation-9", { stepComplete: yes, wantsToStop: yes })),
      ].map(({ proposal, decision, view }) => ({ proposal, decision, step: view.stepLabel })),
    ).toStrictEqual([
      { proposal: nothing, decision: null, step: "topic" },
      { proposal: nothing, decision: null, step: "topic" },
    ]);
  });
});

describe("blank commits, resumed answers and cut follow-ups", () => {
  it("a blank commit with nothing being judged and no cut output changes nothing", () => {
    const harness = onTopic();

    expect(harness.on(textFinal("  "))).toMatchObject({ proposal: nothing, decision: null });
  });

  it("an answer resumed while being judged is judged once, as a whole, even when the commit that resumes it is blank: the earlier observation's answers no longer count", () => {
    const harness = onTopic();
    harness.on(textFinal("<first part>"));
    const rejudged = harness.on(textFinal(""));
    const late = harness.on(result("observation-2", { stepComplete: yes, wantsToStop: no }));
    const decided = harness.on(result("observation-3", { stepComplete: no, wantsToStop: no }));

    expect({
      rejudged: rejudged.proposal,
      late: late.decision,
      decided: decided.decision,
    }).toStrictEqual({
      rejudged: observe("observation-3", "stepComplete", "wantsToStop"),
      late: null,
      decided: {
        step: "topic",
        turn: 1,
        source: "observation",
        observations: { stepComplete: { value: false }, wantsToStop: { value: false } },
        outcome: "stay",
      },
    });
  });

  it("after a follow-up cut before its end, a blank commit speaks the step again with its turns unchanged; the cut never makes the step unheard", () => {
    const harness = onTopic();
    harness.on(textFinal("<answer>"));
    harness.on(result("observation-2", { stepComplete: no, wantsToStop: no }));
    harness.on(cut("topic", { started: false, heardMs: 0, heardText: "" }));
    const respoken = harness.on(textFinal(""));
    const whileSpeaking = harness.on(textFinal(""));
    harness.on(cut("topic", { started: false, heardMs: 0, heardText: "" }));
    const answered = harness.on(textFinal("<answer>"));

    expect({
      respoken: { proposal: respoken.proposal, decision: respoken.decision },
      whileSpeaking: whileSpeaking.decision,
      answered: answered.proposal,
    }).toStrictEqual({
      respoken: {
        proposal: speak,
        decision: { step: "topic", turn: 1, source: "deterministic", outcome: "stay" },
      },
      whileSpeaking: null,
      answered: observe("observation-3", "wantsToStop"),
    });
  });

  it("after an unheard prompt is cut, a blank commit asks it again", () => {
    const harness = started();
    harness.on(cut("intro", { started: false, heardMs: 0, heardText: "" }));

    expect(harness.on(textFinal(""))).toMatchObject({
      proposal: speak,
      decision: { step: "intro", turn: 0, source: "deterministic", outcome: "reask_unheard" },
    });
  });
});

test("the time limit closes with the farewell, or with none when the input has none", () => {
  const timeLimit: DesignEvent = { source: "clock", kind: "time_limit" };

  expect([
    onTopic().on(timeLimit).proposal,
    started(edited(orderedSteps, "farewell")).on(timeLimit).proposal,
  ]).toStrictEqual([
    closeWithFarewell,
    { kind: "request", request: { kind: "close", farewell: { kind: "none" } } },
  ]);
});
