/**
 * Goodbye, as package 7 runs it (`worker/conversations/goodbyeInterview.ts`): interviewing with
 * `finish_interview`, then the caller's closing sentence, which no model generates (#1025). The
 * interviewer speaks first. `finish_interview` and the time limit both close with the sentence,
 * which plays once the interviewer's words in flight have finished (D5, D6, #1227); the closing
 * allowance is the input's maximum closing duration. Its input contract accepts exactly what
 * package 7's decoder accepts. It requires automatic replies and tool calls; its closing sentence
 * is the closing's farewell, which belongs to the execution contract, so it needs no capability
 * (D25).
 *
 * Piece: designs/goodbye
 * Implements: D4, D5, D6, D11, D25, E3
 * Plan: ../../../../docs/plans/runtime-target-design.md#the-design-api
 */
import { automaticReply } from "../../capabilities/automaticReply.ts";
import { toolCalls } from "../../capabilities/toolCalls.ts";
import { noTimers, propose, requestClose, Schema, type Design } from "../api/design.ts";

const text = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));
const duration = Schema.Int.check(Schema.isGreaterThan(0));

const goodbyeInput = Schema.Struct({
  contract: Schema.Literal("goodbye-interview-input/v1"),
  interviewingDurationMs: duration,
  maximumClosingDurationMs: duration,
  interviewing: Schema.Struct({
    instructions: Schema.Struct({ kind: Schema.Literal("literal"), text }),
    toolDescriptions: Schema.Struct({ finish_interview: text }),
  }),
  goodbye: Schema.Struct({ closingSentence: text }),
});

export type GoodbyeInput = typeof goodbyeInput.Type;

const requires = [automaticReply, toolCalls] as const;

export const goodbyeDesign: Design<null, GoodbyeInput, typeof requires> = {
  name: "goodbye",
  input: { version: "goodbye-interview-input/v1", schema: goodbyeInput },
  declarations: {
    requires,
    taskKinds: [],
    timers: noTimers,
    timeLimitMs: (input) => input.interviewingDurationMs,
    closingAllowanceMs: (input) => input.maximumClosingDurationMs,
  },
  start: () => ({
    state: null,
    opening: [{ kind: "speak", source: { kind: "model" }, inFlight: "finish" }],
  }),
  on: (state, event, input) => {
    const finish =
      event.kind === "time_limit" ||
      (event.kind === "tool_call" && event.name === "finish_interview");

    return {
      state,
      proposal: finish
        ? requestClose({ kind: "sentence", text: input.goodbye.closingSentence })
        : propose(),
    };
  },
  view: (_state, input) => ({
    stepLabel: "interviewing",
    instructions: input.interviewing.instructions.text,
    tools: [
      {
        name: "finish_interview",
        description: input.interviewing.toolDescriptions.finish_interview,
      },
    ],
    replyMode: "automatic",
  }),
};
