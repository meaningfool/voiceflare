// Cascade's language model, Cerebras's Chat Completions, on workerd against its wire: the
// streamed request with the key, the conversation, the tools, the reasoning effort and its output
// cap; the reply's text with reasoning's blank lines trimmed, its tool calls and its usage; a
// capacity refusal asked again after its wait; and the failures that end a reply.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { providersPlatform, type ProvidersPlatform } from "./testing/providersPlatform.ts";

let platform: ProvidersPlatform;

beforeAll(async () => {
  platform = await providersPlatform();
}, 30_000);

afterAll(async () => {
  await platform?.dispose();
});

/** The request a scenario's reply sends, its key naming the scenario. */
const request = (scenario: string) => ({
  path: "/v1/chat/completions",
  method: "POST",
  authorization: `Bearer probe-key-${scenario}`,
  apiKey: null,
  upgrade: null,
  accept: "text/event-stream",
  body: {
    model: "qwen-3.8-27b",
    stream: true,
    messages: [
      { role: "system", content: "<instructions>" },
      { role: "assistant", content: "Hello." },
      { role: "user", content: "Hi." },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "finish",
          description: "<finish>",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
    reasoning_effort: "medium",
    max_completion_tokens: 2048,
  },
});

const reply = [
  { kind: "text", text: "Bonjour, " },
  { kind: "text", text: "au revoir." },
  { kind: "tool_call", callId: "call-1", name: "finish" },
  { kind: "usage", model: "qwen-3.8-27b", inputTokens: 120, outputTokens: 9 },
];

describe("Cerebras Chat Completions on workerd", () => {
  it("streams a reply's text, tool call and usage from the request it sends", async () => {
    expect(await platform.probe({ probe: "llm", scenario: "cerebras" })).toEqual({ events: reply });
    expect(await platform.received("cerebras")).toEqual([request("cerebras")]);
  });

  it("asks again after a capacity refusal's wait", async () => {
    expect(await platform.probe({ probe: "llm", scenario: "cerebras-queue" })).toEqual({
      events: [{ kind: "retry", refusal: "queue_exceeded", attempt: 1, waitMs: 500 }, ...reply],
    });
    expect(await platform.received("cerebras-queue")).toEqual([
      request("cerebras-queue"),
      request("cerebras-queue"),
    ]);
  });

  it.each([
    { scenario: "cerebras-quota", failed: "cerebras_http_429_token_quota_exceeded" },
    { scenario: "cerebras-length", failed: "cerebras_incomplete_length" },
    { scenario: "cerebras-cut", failed: "cerebras_stream_closed" },
  ])("fails a reply on $failed", async ({ scenario, failed }) => {
    expect(await platform.probe({ probe: "llm", scenario })).toEqual({ failed });
    expect(await platform.received(scenario)).toEqual([request(scenario)]);
  });
});
