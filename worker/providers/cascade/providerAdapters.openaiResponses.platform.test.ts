// Cascade's language model on OpenAI Responses, on workerd against its wire: the streamed request
// with the key, the instructions as written as its first input, the conversation, the tools, the
// reasoning effort, no output cap and nothing stored; the opening's request, with no tool; the
// reply's text, its tool call and its usage, the events it does not read passed over; and the
// failures that end a reply.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { providersPlatform, type ProvidersPlatform } from "./testing/providersPlatform.ts";

let platform: ProvidersPlatform;

beforeAll(async () => {
  platform = await providersPlatform();
}, 30_000);

afterAll(async () => {
  await platform?.dispose();
});

/** A reply's request: literal instructions, the conversation, `finish`, and no output cap. */
const replyBody = {
  model: "gpt-5.4-mini-2026-03-17",
  stream: true,
  store: false,
  input: [
    { role: "developer", content: "<instructions>" },
    { role: "assistant", content: "Hello." },
    { role: "user", content: "Hi." },
  ],
  tools: [
    {
      type: "function",
      name: "finish",
      description: "<finish>",
      parameters: { type: "object", properties: {} },
      strict: false,
    },
  ],
  reasoning: { effort: "medium" },
};

/** The opening's request: the instructions alone, and no tool. */
const openingBody = {
  model: "gpt-5.4-mini-2026-03-17",
  stream: true,
  store: false,
  input: [{ role: "developer", content: "<instructions>" }],
  reasoning: { effort: "medium" },
};

/** The request a scenario's reply sends, its key naming the scenario. */
const request = (scenario: string, body: typeof replyBody | typeof openingBody) => ({
  path: "/v1/responses",
  method: "POST",
  authorization: `Bearer probe-key-${scenario}`,
  apiKey: null,
  upgrade: null,
  accept: "text/event-stream",
  body,
});

const reply = [
  { kind: "text", text: "Bonjour, " },
  { kind: "text", text: "au revoir." },
  { kind: "tool_call", callId: "call_1", name: "finish" },
  { kind: "usage", model: "gpt-5.4-mini-2026-03-17", inputTokens: 150, outputTokens: 12 },
];

describe("OpenAI Responses on workerd", () => {
  it("streams a reply's text, tool call and usage from the request it sends", async () => {
    expect(await platform.probe({ probe: "llm", provider: "openai", scenario: "openai" })).toEqual({
      events: reply,
    });
    expect(await platform.received("openai")).toEqual([request("openai", replyBody)]);
  });

  it("asks the opening with the instructions alone and no tool", async () => {
    expect(
      await platform.probe({
        probe: "llm",
        provider: "openai",
        scenario: "openai-opening",
        opening: "yes",
      }),
    ).toEqual({ events: reply });
    expect(await platform.received("openai-opening")).toEqual([
      request("openai-opening", openingBody),
    ]);
  });

  it.each([
    { scenario: "openai-refused", failed: "openai_http_429" },
    { scenario: "openai-failed", failed: "openai_failed_server_error" },
    { scenario: "openai-incomplete", failed: "openai_incomplete_content_filter" },
    { scenario: "openai-error", failed: "openai_error_insufficient_quota" },
    { scenario: "openai-cut", failed: "openai_stream_closed" },
  ])("fails a reply on $failed", async ({ scenario, failed }) => {
    expect(await platform.probe({ probe: "llm", provider: "openai", scenario })).toEqual({
      failed,
    });
    expect(await platform.received(scenario)).toEqual([request(scenario, replyBody)]);
  });
});
