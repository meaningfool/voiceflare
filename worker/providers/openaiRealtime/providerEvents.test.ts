import { describe, expect, it } from "vitest";
import { normalizeProviderRealtimeEvent, parseRealtimeEvent } from "./providerEvents.ts";

/** A side connection's text message as the host observes it: decoded once, then normalized. */
const observed = (text: string) => normalizeProviderRealtimeEvent(parseRealtimeEvent(text));

describe("provider event ingress", () => {
  describe("wire ingress", () => {
    it("retains malformed, unsupported, and binary message behavior", () => {
      expect(observed("{not-json")).toMatchObject({
        type: "unparseable_text",
        toolInvocations: [],
        error: null,
      });
      expect(parseRealtimeEvent(new ArrayBuffer(12))).toEqual({
        type: "binary_message",
        byteLength: 12,
      });
      expect(parseRealtimeEvent({ size: 7 })).toEqual({
        type: "binary_message",
        byteLength: 7,
      });
      expect(parseRealtimeEvent({ byteLength: null, size: 7 })).toEqual({
        type: "binary_message",
        byteLength: 7,
      });
      expect(parseRealtimeEvent({ byteLength: Number.POSITIVE_INFINITY })).toEqual({
        type: "binary_message",
        byteLength: Number.POSITIVE_INFINITY,
      });
      expect(parseRealtimeEvent(42)).toEqual({
        type: "binary_message",
        byteLength: null,
      });
      expect(parseRealtimeEvent("1e400")).toBe(Number.POSITIVE_INFINITY);
      expect(Array.isArray(parseRealtimeEvent(`${"[".repeat(2_048)}0${"]".repeat(2_048)}`))).toBe(
        true,
      );
    });

    it.each([
      {},
      { type: 42, error: { message: 42, code: [] }, response: { output: [{}] } },
      {
        type: "response.function_call_arguments.done",
        call_id: 42,
        response_id: [],
        name: "finish",
      },
    ])("keeps malformed consumer fields out of normalized owned values (%o)", (event) => {
      const normalized = observed(JSON.stringify(event));
      expect(normalized.type).toBe(typeof event.type === "string" ? event.type : "unknown");
      expect(normalized.toolInvocations).toEqual(
        typeof event.type === "string" && event.type === "response.function_call_arguments.done"
          ? [{ type: event.type, toolName: "finish" }]
          : [],
      );
      expect(normalized).not.toHaveProperty("transcriptObservation");
      expect(normalized.error).toBeNull();
      expect(normalized.diagnosticSummary).not.toHaveProperty("call_id");
      // The record's payload, as the Run's log keeps its JSON.
      expect(JSON.stringify(normalized.runtimeEventPayload)).not.toContain('"callId"');
    });

    it("excludes arbitrary raw keys, and an identity under a `__proto__` key, from the owned output", () => {
      const event = {
        type: "response.function_call_arguments.done",
        name: "finish",
        call_id: "call",
        response_id: "response",
      };

      // The wire carries text, never a prototype: a `__proto__` key in it is a key like any
      // other, and the identity it holds is not the event's own.
      const wire = JSON.stringify({ ...event, unrelated: "secret" }).replace(
        /\}$/u,
        ',"__proto__":{"item_id":"inherited"}}',
      );

      const normalized = observed(wire);
      expect(normalized.toolInvocations).toEqual([
        {
          type: "response.function_call_arguments.done",
          toolName: "finish",
          callId: "call",
          responseId: "response",
        },
      ]);
      expect(JSON.stringify(normalized.runtimeEventPayload)).not.toContain('"unrelated"');
      expect(normalized.runtimeEventPayload).toHaveProperty("itemId", undefined);
      // The event's own identity is kept.
      expect(
        observed(JSON.stringify({ ...event, item_id: "own" })).runtimeEventPayload,
      ).toHaveProperty("itemId", "own");
    });
  });

  it("omits absent optional provider error fields", () => {
    expect(observed(JSON.stringify({ type: "error" })).error).toEqual({
      reportAsDegradation: true,
    });
  });

  it("keeps an error's codes and never its message, whatever the message holds", () => {
    const secret = `sk-${"fake-Key_0".repeat(4)}`;

    const data = JSON.stringify({
      type: "error",
      event_id: "envelope",
      error: {
        type: "invalid_request_error",
        code: "invalid_api_key",
        message: `Incorrect API key provided: ${secret}.`,
        param: "session.model",
        event_id: "command",
      },
    });

    const normalized = observed(data);

    expect(normalized.error).toEqual({
      type: "invalid_request_error",
      code: "invalid_api_key",
      reportAsDegradation: true,
    });
    expect(normalized.diagnosticSummary.error).toEqual({
      type: "invalid_request_error",
      code: "invalid_api_key",
      param: "session.model",
      event_id: "command",
    });
    expect(normalized.runtimeEventPayload.error).toEqual({
      type: "invalid_request_error",
      code: "invalid_api_key",
      param: "session.model",
      eventId: "command",
    });
    expect(JSON.stringify(normalized)).not.toContain("Incorrect API key");
  });

  it("preserves serialized provider event field order", () => {
    const { diagnosticSummary } = observed(
      JSON.stringify({
        type: "response.function_call_arguments.done",
        response_id: "response_1",
        item_id: "item_1",
        call_id: "call_1",
        name: "finish",
      }),
    );

    expect(Object.keys(diagnosticSummary)).toEqual(["type", "item_id", "response_id"]);
  });
});

describe("provider tool calls and errors", () => {
  it("reads a finished response's function calls in order, with the ids it gives", () => {
    const toolInvocations = (response: string) =>
      observed(`{"type":"response.done","response":${response}}`).toolInvocations;

    expect(
      toolInvocations(
        '{"id":"resp_finish","output":[{"id":"item_finish","type":"function_call","name":"finish","call_id":"call_1"}]}',
      ),
    ).toEqual([
      {
        type: "response.done",
        toolName: "finish",
        callId: "call_1",
        itemId: "item_finish",
        responseId: "resp_finish",
      },
    ]);
    expect(
      toolInvocations('{"id":"resp_2","output":[{"type":"function_call","name":"finish"}]}'),
    ).toEqual([{ type: "response.done", toolName: "finish", responseId: "resp_2" }]);
  });

  it.each(["input_audio_buffer_commit_empty", "response_cancel_not_active"])(
    "an error answering one of Ending's steps (%s) is no degradation, and its diagnostic keeps the command it answers",
    (code) => {
      const data = JSON.stringify({
        type: "error",
        event_id: "envelope",
        error: { code, event_id: "command", message: "Nothing to do", unrelated: "private" },
      });

      expect(observed(data).error).toEqual({ code, reportAsDegradation: false });
      expect(observed(data).diagnosticSummary.error).toEqual({ code, event_id: "command" });
    },
  );

  it.each(["input_audio_buffer_commit_empty_extra", "unknown", 42, null])(
    "any other error code (%o) is a degradation",
    (code) => {
      const data = JSON.stringify({ type: "error", error: { code, event_id: "command" } });

      expect(observed(data).error?.reportAsDegradation).toBe(true);
    },
  );

  it("an event that is not an error has none, whatever its nested fields", () => {
    const data = JSON.stringify({
      type: "rate_limits.updated",
      event_id: "envelope",
      error: { code: "input_audio_buffer_commit_empty", event_id: "command" },
    });

    expect(observed(data).error).toBeNull();
    expect(observed(data).diagnosticSummary.error).toEqual({
      code: "input_audio_buffer_commit_empty",
      event_id: "command",
    });
  });
});
