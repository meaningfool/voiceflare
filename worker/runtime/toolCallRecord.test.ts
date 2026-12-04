import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import { decodeRuntimeToolCallPayload } from "./toolCallRecord.ts";

const ignored = {
  toolName: "next_question",
  toolCallId: "call_1",
  responseId: "resp_1",
  argumentsBytes: 2,
  state: { phase: "live", step: "question-2" },
  context: { questionIndex: 1, questionCount: 2 },
  outcome: "ignored",
  reason: "no_transition",
};

describe("Runtime tool-call record payload", () => {
  it("returns the owned payload without the Run diagnostic context Runtime adds, or the visit fields records before #1272 carried", () => {
    expect(
      decodeRuntimeToolCallPayload(
        JSON.stringify({
          ...ignored,
          surface: "lab",
          environment: "local",
          visitId: null,
          operationId: null,
        }),
      ),
    ).toEqual(ignored);

    const transitioned = {
      ...ignored,
      toolName: "finish_interview",
      outcome: "transitioned",
      to: { phase: "closing", farewell: true },
      reason: undefined,
      context: undefined,
    };

    expect(decodeRuntimeToolCallPayload(JSON.stringify(transitioned))).toEqual({
      toolName: "finish_interview",
      toolCallId: "call_1",
      responseId: "resp_1",
      argumentsBytes: 2,
      state: { phase: "live", step: "question-2" },
      outcome: "transitioned",
      to: { phase: "closing", farewell: true },
    });
  });

  it("reads a record stored before #1257 under package 7's state names, as it was stored", () => {
    const stored = {
      ...ignored,
      toolName: "finish_interview",
      state: "question",
      outcome: "transitioned",
      to: "finishing",
      reason: undefined,
    };

    expect(decodeRuntimeToolCallPayload(JSON.stringify(stored))).toMatchObject({
      state: "question",
      outcome: "transitioned",
      to: "finishing",
    });
  });

  it.each([
    ["non-JSON text", "{"],
    ["a JSON value that is not a payload", "[]"],
    ["a missing tool name", JSON.stringify({ ...ignored, toolName: undefined })],
    ["a numeric call ID", JSON.stringify({ ...ignored, toolCallId: 7 })],
    ["negative argument bytes", JSON.stringify({ ...ignored, argumentsBytes: -1 })],
    ["an unknown outcome", JSON.stringify({ ...ignored, outcome: "dropped" })],
    ["an ignored call without a reason", JSON.stringify({ ...ignored, reason: undefined })],
    ["a rejection with an ignore reason", JSON.stringify({ ...ignored, outcome: "rejected" })],
    [
      "a transition without its target",
      JSON.stringify({ ...ignored, outcome: "transitioned", reason: undefined }),
    ],
    ["a live state without its step", JSON.stringify({ ...ignored, state: { phase: "live" } })],
    [
      "a live state with an empty step",
      JSON.stringify({ ...ignored, state: { phase: "live", step: "" } }),
    ],
    [
      "a closing that does not say whether it speaks a farewell",
      JSON.stringify({ ...ignored, state: { phase: "closing", farewell: "yes" } }),
    ],
    ["an unknown phase", JSON.stringify({ ...ignored, state: { phase: "ending" } })],
    [
      "a state with a field of its own",
      JSON.stringify({ ...ignored, state: { phase: "live", step: "question-2", deadlineAt: 1 } }),
    ],
    ["a state name neither vocabulary has", JSON.stringify({ ...ignored, state: "closing" })],
  ])("rejects %s", (_case, payloadJson) => {
    expect(() => decodeRuntimeToolCallPayload(payloadJson)).toThrow(Schema.SchemaError);
  });
});
