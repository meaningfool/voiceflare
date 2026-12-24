// Cascade's decision model, Cerebras's Chat Completions, OpenAI Responses and TypeSafe's System One,
// on workerd against their wires, asked through the retry policy the driver asks with: one request
// per attempt, not streamed, with the key; for the language models, the evaluation's framing and
// the step's instructions and descriptions first, the conversation with the participant's turns
// joined, the static strict schema, `none` for the reasoning effort and a cap of 128 tokens, no
// tool, nothing stored at OpenAI, and never Cerebras's `reasoning_format`; for TypeSafe's Jev, the
// step's instructions and the conversation, its participant's turns joined, as the state, and
// each question as a `noul` one with the caller's description, with no framing; the answers with
// their tokens, Jev's each true from the threshold with its probability of true kept, and the
// model that answered; one retry after a `429` or a `5xx` and none after a second; the failures
// that end an observation for good; and the policy's time, which it keeps no clock for: an answer
// is read however late it comes, and a passing failure is asked again 150 ms later however late it
// comes, the Run's 3,000 ms wait being the one bound.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { providersPlatform, type ProvidersPlatform } from "./testing/providersPlatform.ts";

let platform: ProvidersPlatform;

beforeAll(async () => {
  platform = await providersPlatform();
}, 30_000);

afterAll(async () => {
  await platform?.dispose();
});

/** The framing, then the step's instructions and both questions' descriptions, as written. */
const framing = [
  "You evaluate a conversation between an agent and a participant. You never take part in it.",
  "The agent follows these instructions in the current step:",
  "<step instructions>",
  "After the conversation that follows, answer each question about it with true or false, as JSON with exactly these keys:",
  "- stepComplete: <complete>",
  "- wantsToStop: <stop>",
].join("\n\n");

/** The conversation, the participant's two turns in a row joined into one. */
const conversation = [
  { role: "assistant", content: "Quel est votre outil préféré ?" },
  { role: "user", content: "Euh.\nMon marteau." },
];

/** The static schema for both questions. */
const schema = {
  type: "object",
  properties: { stepComplete: { type: "boolean" }, wantsToStop: { type: "boolean" } },
  required: ["stepComplete", "wantsToStop"],
  additionalProperties: false,
};

const answers = {
  stepComplete: { kind: "boolean", value: true },
  wantsToStop: { kind: "boolean", value: false },
};

/** What a scenario's observation sent Cerebras, its key naming the scenario. */
const cerebrasRequest = (scenario: string) => ({
  path: "/v1/chat/completions",
  method: "POST",
  authorization: `Bearer probe-key-${scenario}`,
  apiKey: null,
  upgrade: null,
  accept: "application/json",
  body: {
    model: "qwen-3.8-27b",
    stream: false,
    messages: [{ role: "system", content: framing }, ...conversation],
    response_format: {
      type: "json_schema",
      json_schema: { name: "step_complete_and_wants_to_stop", strict: true, schema },
    },
    reasoning_effort: "none",
    max_completion_tokens: 128,
  },
});

/** What a scenario's observation sent OpenAI, its key naming the scenario. */
const openaiRequest = (scenario: string) => ({
  path: "/v1/responses",
  method: "POST",
  authorization: `Bearer probe-key-${scenario}`,
  apiKey: null,
  upgrade: null,
  accept: "application/json",
  body: {
    model: "gpt-5.4-mini-2026-03-17",
    store: false,
    input: [{ role: "developer", content: framing }, ...conversation],
    text: {
      format: {
        type: "json_schema",
        name: "step_complete_and_wants_to_stop",
        strict: true,
        schema,
      },
    },
    reasoning: { effort: "none" },
    max_output_tokens: 128,
  },
});

/** What a scenario's observation sent TypeSafe, its key naming the scenario. */
const typesafeRequest = (scenario: string) => ({
  path: "/v1/systemone",
  method: "POST",
  authorization: `Bearer probe-key-${scenario}`,
  apiKey: null,
  upgrade: null,
  accept: "application/json",
  body: {
    model: "jev-latest",
    state: {
      stepInstructions: "<step instructions>",
      conversation: [
        { role: "agent", text: "Quel est votre outil préféré ?" },
        { role: "participant", text: "Euh.\nMon marteau." },
      ],
    },
    questions: {
      stepComplete: { type: "noul", instructions: "<complete>" },
      wantsToStop: { type: "noul", instructions: "<stop>" },
    },
  },
});

/** TypeSafe's tokens, under the name of the model that answered rather than the alias asked. */
const typesafeUsage = { model: "jev-2026-12-01", inputTokens: 140, outputTokens: 2 };

const observe = (scenario: string, provider: string, threshold?: number) =>
  platform.probe({
    probe: "observe",
    scenario,
    provider,
    ...(threshold === undefined ? {} : { threshold: String(threshold) }),
  });

describe("Cerebras's decision model on workerd", () => {
  it("answers an observation as strict JSON, with its tokens, from the one request it sends", async () => {
    expect(await observe("observe-cerebras", "cerebras")).toEqual({
      answered: {
        answers,
        usage: { model: "qwen-3.8-27b", inputTokens: 210, outputTokens: 11 },
      },
      askedAgain: [],
    });
    expect(await platform.received("observe-cerebras")).toEqual([
      cerebrasRequest("observe-cerebras"),
    ]);
  });

  it("asks once more after a 5xx, which Cerebras did not bill, and fails on a second", async () => {
    expect(await observe("observe-cerebras-busy", "cerebras")).toMatchObject({
      answered: { answers },
      askedAgain: [{ code: "cerebras_http_503", waitMs: 150 }],
    });
    expect(await observe("observe-cerebras-busy-twice", "cerebras")).toEqual({
      failed: "cerebras_http_503",
      transient: true,
      askedAgain: [{ code: "cerebras_http_503", waitMs: 150 }],
    });
    expect(await platform.received("observe-cerebras-busy-twice")).toEqual([
      cerebrasRequest("observe-cerebras-busy-twice"),
      cerebrasRequest("observe-cerebras-busy-twice"),
    ]);
  });

  it.each([
    { scenario: "observe-cerebras-length", failed: "cerebras_observation_truncated" },
    { scenario: "observe-cerebras-malformed", failed: "cerebras_observation_malformed" },
    { scenario: "observe-cerebras-refused", failed: "cerebras_http_400" },
  ])("fails an observation for good on $failed, asking once", async ({ scenario, failed }) => {
    expect(await observe(scenario, "cerebras")).toEqual({
      failed,
      transient: false,
      askedAgain: [],
    });
    expect(await platform.received(scenario)).toEqual([cerebrasRequest(scenario)]);
  });
});

describe("OpenAI's decision model on workerd", () => {
  it("answers an observation as strict JSON, with its tokens, from the one request it sends, passing over its reasoning", async () => {
    expect(await observe("observe-openai", "openai")).toEqual({
      answered: {
        answers,
        usage: { model: "gpt-5.4-mini-2026-03-17", inputTokens: 230, outputTokens: 12 },
      },
      askedAgain: [],
    });
    expect(await platform.received("observe-openai")).toEqual([openaiRequest("observe-openai")]);
  });

  it("asks once more after a 429, which OpenAI did not bill", async () => {
    expect(await observe("observe-openai-limited", "openai")).toMatchObject({
      answered: { answers },
      askedAgain: [{ code: "openai_http_429", waitMs: 150 }],
    });
    expect(await platform.received("observe-openai-limited")).toEqual([
      openaiRequest("observe-openai-limited"),
      openaiRequest("observe-openai-limited"),
    ]);
  });

  it.each([
    { scenario: "observe-openai-incomplete", failed: "openai_observation_truncated" },
    { scenario: "observe-openai-refusal", failed: "openai_observation_refused" },
    { scenario: "observe-openai-refused", failed: "openai_http_422" },
  ])("fails an observation for good on $failed, asking once", async ({ scenario, failed }) => {
    expect(await observe(scenario, "openai")).toEqual({ failed, transient: false, askedAgain: [] });
    expect(await platform.received(scenario)).toEqual([openaiRequest(scenario)]);
  });
});

describe("TypeSafe's Jev as the decision model on workerd", () => {
  // Jev says the step is complete with a probability of 0.75, and that the participant wants to
  // stop with 0.25.
  it.each([
    {
      scenario: "observe-typesafe",
      threshold: 0.5,
      stepComplete: true,
      wantsToStop: false,
    },
    {
      scenario: "observe-typesafe-strict",
      threshold: 0.8,
      stepComplete: false,
      wantsToStop: false,
    },
    {
      scenario: "observe-typesafe-lenient",
      threshold: 0.25,
      stepComplete: true,
      wantsToStop: true,
    },
  ])(
    "answers each question true from the threshold $threshold, keeping its probability of true, with the model that answered and its tokens, from the one request it sends with the caller's texts and no framing",
    async ({ scenario, threshold, stepComplete, wantsToStop }) => {
      expect(await observe(scenario, "typesafe", threshold)).toEqual({
        answered: {
          answers: {
            stepComplete: { kind: "boolean", value: stepComplete, probability: 0.75 },
            wantsToStop: { kind: "boolean", value: wantsToStop, probability: 0.25 },
          },
          usage: typesafeUsage,
        },
        askedAgain: [],
      });
      expect(await platform.received(scenario)).toEqual([typesafeRequest(scenario)]);
    },
  );

  it.each([
    { scenario: "observe-typesafe-busy", code: "typesafe_http_503" },
    { scenario: "observe-typesafe-limited", code: "typesafe_http_429" },
  ])(
    "asks once more after $code, which TypeSafe did not bill, 150 ms later",
    async ({ scenario, code }) => {
      expect(await observe(scenario, "typesafe")).toMatchObject({
        answered: { usage: typesafeUsage },
        askedAgain: [{ code, waitMs: 150 }],
      });
      expect(await platform.received(scenario)).toEqual([
        typesafeRequest(scenario),
        typesafeRequest(scenario),
      ]);
    },
  );

  it("fails on a second 5xx, asking no third time", async () => {
    expect(await observe("observe-typesafe-busy-twice", "typesafe")).toEqual({
      failed: "typesafe_http_503",
      transient: true,
      askedAgain: [{ code: "typesafe_http_503", waitMs: 150 }],
    });
    expect(await platform.received("observe-typesafe-busy-twice")).toEqual([
      typesafeRequest("observe-typesafe-busy-twice"),
      typesafeRequest("observe-typesafe-busy-twice"),
    ]);
  });

  it.each([
    { scenario: "observe-typesafe-refused", failed: "typesafe_http_400" },
    { scenario: "observe-typesafe-invalid", failed: "typesafe_http_422" },
    // An answer that leaves a question out, gives a probability past 1, or accounts no tokens.
    { scenario: "observe-typesafe-unanswered", failed: "typesafe_observation_malformed" },
    { scenario: "observe-typesafe-improbable", failed: "typesafe_observation_malformed" },
    { scenario: "observe-typesafe-unaccounted", failed: "typesafe_observation_malformed" },
  ])("fails an observation for good on $scenario, asking once", async ({ scenario, failed }) => {
    expect(await observe(scenario, "typesafe")).toEqual({
      failed,
      transient: false,
      askedAgain: [],
    });
    expect(await platform.received(scenario)).toEqual([typesafeRequest(scenario)]);
  });
});

describe("the decision models' time on workerd", () => {
  // The observations wait on the providers' clock at once, so the test takes the longest of them,
  // under 3 s. TypeSafe's Jev asks through the same policy as the language models.
  it("reads an answer past the 2,550 ms an observation once had, and asks again 150 ms after a passing failure that came too late for a retry once", async () => {
    const [cerebrasSlow, openaiSlow, typesafeSlow, cerebrasLate, openaiLate, typesafeLate] =
      await Promise.all([
        observe("observe-cerebras-slow", "cerebras"),
        observe("observe-openai-slow", "openai"),
        observe("observe-typesafe-slow", "typesafe"),
        observe("observe-cerebras-busy-late", "cerebras"),
        observe("observe-openai-limited-late", "openai"),
        observe("observe-typesafe-busy-late", "typesafe"),
      ]);

    const cerebrasAnswered = {
      answered: {
        answers,
        usage: { model: "qwen-3.8-27b", inputTokens: 210, outputTokens: 11 },
      },
    };
    const openaiAnswered = {
      answered: {
        answers,
        usage: { model: "gpt-5.4-mini-2026-03-17", inputTokens: 230, outputTokens: 12 },
      },
    };
    const typesafeAnswered = {
      answered: {
        answers: {
          stepComplete: { kind: "boolean", value: true, probability: 0.75 },
          wantsToStop: { kind: "boolean", value: false, probability: 0.25 },
        },
        usage: typesafeUsage,
      },
    };

    expect({
      cerebrasSlow,
      openaiSlow,
      typesafeSlow,
      cerebrasLate,
      openaiLate,
      typesafeLate,
    }).toEqual({
      // Each answered 2,800 ms after its one request.
      cerebrasSlow: { ...cerebrasAnswered, askedAgain: [] },
      openaiSlow: { ...openaiAnswered, askedAgain: [] },
      typesafeSlow: { ...typesafeAnswered, askedAgain: [] },
      // Each refused 1,400 ms in, asked again 150 ms later, and answered 1,400 ms after that.
      cerebrasLate: {
        ...cerebrasAnswered,
        askedAgain: [{ code: "cerebras_http_503", waitMs: 150 }],
      },
      openaiLate: { ...openaiAnswered, askedAgain: [{ code: "openai_http_429", waitMs: 150 }] },
      typesafeLate: {
        ...typesafeAnswered,
        askedAgain: [{ code: "typesafe_http_503", waitMs: 150 }],
      },
    });
    expect([
      await platform.received("observe-cerebras-slow"),
      await platform.received("observe-openai-slow"),
      await platform.received("observe-typesafe-slow"),
      await platform.received("observe-cerebras-busy-late"),
      await platform.received("observe-openai-limited-late"),
      await platform.received("observe-typesafe-busy-late"),
    ]).toEqual([
      [cerebrasRequest("observe-cerebras-slow")],
      [openaiRequest("observe-openai-slow")],
      [typesafeRequest("observe-typesafe-slow")],
      [
        cerebrasRequest("observe-cerebras-busy-late"),
        cerebrasRequest("observe-cerebras-busy-late"),
      ],
      [openaiRequest("observe-openai-limited-late"), openaiRequest("observe-openai-limited-late")],
      [
        typesafeRequest("observe-typesafe-busy-late"),
        typesafeRequest("observe-typesafe-busy-late"),
      ],
    ]);
  });
});
