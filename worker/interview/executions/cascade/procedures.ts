/**
 * Cascade's procedures, written as data (D13): the fixed sequence of provider operations Carry
 * out uses for one move, each a list of commands to send and conditions to wait for, with the
 * time each wait may take (X8). A procedure never reads interview or Run state; what it sends
 * is given when it is built, from the current view and the history (X5).
 *
 * - A model reply: request the response; wait for it to start answering; wait for its end,
 *   while each piece of its text goes to synthesis as it arrives; finish synthesis; wait until
 *   its end was delivered to the browser.
 * - A fixed sentence: synthesize it whole with no model request; finish; wait for its first
 *   audio; wait until its end was delivered.
 *
 * The wait bounds are package 7's Cascade time limits (`worker/providers/cascade/
 * providerTimeLimits.ts`): a model response starts to answer within 15 s, speech output
 * produces its first audio within 10 s; settling the last answer is given the same 10 s.
 *
 * Piece: executions/cascade
 * Implements: D13, X5, X8
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */
import type { ModelRequest } from "./messages.ts";
import type { Procedure } from "./state.ts";

export const modelAnswerStartMs = 15_000;
export const firstAudioMs = 10_000;
export const inputSettleMs = 10_000;

export function replyProcedure(outputId: string, request: ModelRequest): Procedure {
  return {
    procedureId: `reply:${outputId}`,
    outputId,
    next: 0,
    armed: false,
    steps: [
      {
        kind: "send",
        command: { driver: "model", op: "respond", responseId: outputId, request },
      },
      { kind: "await", wait: "answer", timeoutMs: modelAnswerStartMs },
      { kind: "await", wait: "model_end", timeoutMs: null },
      { kind: "send", command: { driver: "output", op: "finish", outputId } },
      { kind: "await", wait: "delivery_end", timeoutMs: null },
    ],
  };
}

export function sentenceProcedure(outputId: string, text: string): Procedure {
  return {
    procedureId: `sentence:${outputId}`,
    outputId,
    next: 0,
    armed: false,
    steps: sentenceSteps(outputId, text),
  };
}

export function sentenceSteps(outputId: string, text: string): Procedure["steps"] {
  return [
    { kind: "send", command: { driver: "output", op: "synthesize", outputId, text } },
    { kind: "send", command: { driver: "output", op: "finish", outputId } },
    { kind: "await", wait: "first_audio", timeoutMs: firstAudioMs },
    { kind: "await", wait: "delivery_end", timeoutMs: null },
  ];
}
