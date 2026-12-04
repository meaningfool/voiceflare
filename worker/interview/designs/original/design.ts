/**
 * Original, as package 7 runs it (`worker/conversations/originalInterview.ts`): one prompt and
 * `finish_interview`. The interviewer speaks first. `finish_interview` and the time limit both
 * close with no farewell: the interviewer's words in flight finish and are the closing's last
 * output (D5, D6, #1227). The closing allowance is the input's optional maximum closing
 * duration, 45 s when the input does not set it, as Product's inputs do not.
 *
 * Its input contract takes literal instructions only (D24): package 7's provider prompt
 * reference is not carried over, since nothing sends one and a reference has no place in the
 * view.
 *
 * Piece: designs/original
 * Implements: D4, D5, D6, D11, D24, E5
 * Plan: ../../../../docs/plans/runtime-target-design.md#the-design-api
 */
import {
  defaultMaximumClosingDurationMs,
  noTimers,
  propose,
  requestClose,
  Schema,
  type Design,
} from "../api/design.ts";

const text = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));
const duration = Schema.Int.check(Schema.isGreaterThan(0));

const originalInput = Schema.Struct({
  contract: Schema.Literal("original-interview-input/v1"),
  interviewingDurationMs: duration,
  maximumClosingDurationMs: Schema.optionalKey(duration),
  interviewing: Schema.Struct({
    instructions: Schema.Struct({ kind: Schema.Literal("literal"), text }),
    toolDescriptions: Schema.Struct({ finish_interview: text }),
  }),
});

export type OriginalInput = typeof originalInput.Type;

export const originalDesign: Design<null, OriginalInput> = {
  name: "original",
  input: { version: "original-interview-input/v1", schema: originalInput },
  declarations: {
    timers: noTimers,
    timeLimitMs: (input) => input.interviewingDurationMs,
    closingAllowanceMs: (input) =>
      input.maximumClosingDurationMs ?? defaultMaximumClosingDurationMs,
  },
  start: () => ({
    state: null,
    opening: [{ kind: "speak" }],
  }),
  on: (state, event) =>
    event.kind === "time_limit" || (event.kind === "tool_call" && event.name === "finish_interview")
      ? { state, proposal: requestClose({ kind: "none" }) }
      : { state, proposal: propose() },
  view: (_state, input) => ({
    stepLabel: "interviewing",
    instructions: input.interviewing.instructions.text,
    tools: [
      {
        name: "finish_interview",
        description: input.interviewing.toolDescriptions.finish_interview,
      },
    ],
  }),
};
