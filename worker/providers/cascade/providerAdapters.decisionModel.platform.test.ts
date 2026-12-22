// Cascade's decision model, Cerebras's Chat Completions and OpenAI Responses, on workerd against
// their wires, asked through the retry policy the driver asks with: one request per attempt, not
// streamed, with the key, the evaluation's framing and the step's instructions and descriptions
// first, the conversation with the participant's turns joined, the static strict schema, `none`
// for the reasoning effort and a cap of 128 tokens, no tool, nothing stored at OpenAI, and never
// Cerebras's `reasoning_format`; the answers with their tokens; one retry after a `429` or a `5xx`
// and none after a second; the failures that end an observation for good; and the observation's
// 2,550 ms, which bound its attempts together rather than each by 1,200 ms.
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

const observe = (scenario: string, provider: string) =>
  platform.probe({ probe: "observe", scenario, provider });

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

describe("the decision models' observation budget on workerd", () => {
  // The three observations wait on the providers' clock at once, so the test takes the longest.
  it("waits past 1,200 ms for an answer, fails one past 2,550 ms as timed out, and asks no second time once too little is left", async () => {
    const [slow, overrun, late] = await Promise.all([
      observe("observe-openai-slow", "openai"),
      observe("observe-cerebras-overrun", "cerebras"),
      observe("observe-cerebras-busy-late", "cerebras"),
    ]);

    expect({ slow, overrun, late }).toEqual({
      slow: {
        answered: {
          answers,
          usage: { model: "gpt-5.4-mini-2026-03-17", inputTokens: 230, outputTokens: 12 },
        },
        askedAgain: [],
      },
      overrun: { failed: "decision_model_timeout", transient: false, askedAgain: [] },
      late: { failed: "cerebras_http_503", transient: true, askedAgain: [] },
    });
    expect([
      await platform.received("observe-openai-slow"),
      await platform.received("observe-cerebras-overrun"),
      await platform.received("observe-cerebras-busy-late"),
    ]).toEqual([
      [openaiRequest("observe-openai-slow")],
      [cerebrasRequest("observe-cerebras-overrun")],
      [cerebrasRequest("observe-cerebras-busy-late")],
    ]);
  });
});
