/**
 * OpenAI Responses' messages, read and written as its wire carries them: a reply's request, with
 * literal instructions, the conversation, the tools, the reasoning effort, no output cap and
 * nothing stored, and each streamed event the adapter reads.
 */
import { describe, expect, it } from "vitest";
import { openaiRequestBody, readResponseData } from "./openaiResponsesWire.ts";
import { openaiRecommended } from "./settings.ts";

describe("OpenAI Responses' request", () => {
  it("gives the instructions as written as the first input, then the conversation, and the tools offered", () => {
    expect(
      openaiRequestBody(
        { ...openaiRecommended, reasoningEffort: "xhigh" },
        {
          instructions: "Interview the participant.",
          history: [
            { role: "agent", text: "Hello." },
            { role: "participant", text: "Hi." },
          ],
          tools: [{ name: "finish", description: "Ends the interview." }],
        },
      ),
    ).toEqual({
      model: "gpt-5.4-mini-2026-03-17",
      stream: true,
      store: false,
      input: [
        { role: "developer", content: "Interview the participant." },
        { role: "assistant", content: "Hello." },
        { role: "user", content: "Hi." },
      ],
      tools: [
        {
          type: "function",
          name: "finish",
          description: "Ends the interview.",
          parameters: { type: "object", properties: {} },
          strict: false,
        },
      ],
      reasoning: { effort: "xhigh" },
    });
  });

  it("asks the opening with no tools and no output cap, reasoning `none` as the session says", () => {
    const body = openaiRequestBody(openaiRecommended, {
      instructions: "Interview the participant.",
      history: [],
      tools: [],
    });

    expect(body).toEqual({
      model: "gpt-5.4-mini-2026-03-17",
      stream: true,
      store: false,
      input: [{ role: "developer", content: "Interview the participant." }],
      reasoning: { effort: "none" },
    });
    expect(Object.keys(body)).not.toContain("max_output_tokens");
  });
});

describe("OpenAI Responses' streamed events", () => {
  it("reads text, a completed function call and the completed response's model and tokens", () => {
    expect(
      readResponseData(JSON.stringify({ type: "response.output_text.delta", delta: "Hi" })),
    ).toEqual({
      kind: "text",
      text: "Hi",
    });
    expect(
      readResponseData(
        JSON.stringify({
          type: "response.output_item.done",
          item: { type: "function_call", call_id: "call_1", name: "finish", arguments: "{}" },
        }),
      ),
    ).toEqual({ kind: "tool_call", callId: "call_1", name: "finish" });
    expect(
      readResponseData(
        JSON.stringify({
          type: "response.completed",
          response: {
            model: "gpt-5.4-mini-2026-03-17",
            usage: { input_tokens: 9, output_tokens: 3 },
          },
        }),
      ),
    ).toEqual({
      kind: "completed",
      model: "gpt-5.4-mini-2026-03-17",
      usage: { inputTokens: 9, outputTokens: 3 },
    });
    expect(
      readResponseData(
        JSON.stringify({ type: "response.completed", response: { model: "gpt-5.4-mini" } }),
      ),
    ).toEqual({ kind: "completed", model: "gpt-5.4-mini", usage: null });
  });

  it("fails a reply with OpenAI's code", () => {
    expect(
      readResponseData(
        JSON.stringify({ type: "response.failed", response: { error: { code: "server_error" } } }),
      ),
    ).toEqual({ kind: "failed", code: "openai_failed_server_error" });
    expect(
      readResponseData(
        JSON.stringify({
          type: "response.incomplete",
          response: { incomplete_details: { reason: "max_output_tokens" } },
        }),
      ),
    ).toEqual({ kind: "failed", code: "openai_incomplete_max_output_tokens" });
    expect(
      readResponseData(JSON.stringify({ type: "error", error: { code: "insufficient_quota" } })),
    ).toEqual({ kind: "failed", code: "openai_error_insufficient_quota" });
    expect(
      readResponseData(JSON.stringify({ type: "error", code: "rate_limit_exceeded" })),
    ).toEqual({
      kind: "failed",
      code: "openai_error_rate_limit_exceeded",
    });
    expect(readResponseData(JSON.stringify({ type: "response.failed", response: {} }))).toEqual({
      kind: "failed",
      code: "openai_failed_unknown",
    });
  });

  it("passes over the events and items it does not read, and refuses one it reads in another shape", () => {
    for (const ignored of [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.reasoning_summary_text.delta", delta: "..." },
      { type: "response.output_item.done", item: { type: "message", content: [] } },
      { type: "response.output_item.done", item: { type: "reasoning" } },
    ])
      expect(readResponseData(JSON.stringify(ignored))).toEqual({ kind: "ignored" });

    for (const unreadable of [
      "{",
      JSON.stringify({ delta: "no type" }),
      JSON.stringify({ type: "response.output_text.delta" }),
      JSON.stringify({
        type: "response.output_item.done",
        item: { type: "function_call", name: "finish" },
      }),
      JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 1 } } }),
    ])
      expect(readResponseData(unreadable)).toBeNull();
  });
});
