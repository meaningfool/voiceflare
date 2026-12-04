/**
 * Realtime's closing, built from the farewell (X6, #1025, R7), after package 7's
 * (`worker/providers/openaiRealtime/closing.ts`). Input closes when closing starts (D5): the
 * session update that stops automatic turns also removes the tools, and speech still buffered is
 * committed, so the last answer settles before the closing. Realtime cannot speak a given text
 * without its model, so the model repeats the farewell: one reply with its own instructions, the
 * approved instruction around the sentence, an empty `input` so it starts from no history, no
 * tools and the lowest reasoning, in the default conversation, tagged with the closing so its
 * output carries the identity the Lifecycle names and is filed under the step label `closing`
 * (D28). No closing cuts the interviewer (D5, #1227): the farewell is asked for once what is in
 * flight has played to its end. With no farewell there is nothing to say: the reply in flight, if
 * any, is the closing's last output.
 *
 * Piece: executions/realtime
 * Implements: X6, R7, D5, D28
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */
import type { Farewell } from "../contract/directives.ts";
import type { ClosingResponse } from "./messages.ts";
import { acknowledgementMs, inputSettleMs, procedure } from "./procedures.ts";
import type { Procedure, ProcedureStep } from "./state.ts";

/**
 * The instruction the closing reply is given before its sentence, a blank line between them,
 * approved by the user on 2026-11-05 (#1025). Copied verbatim from package 7's
 * `closingInstruction` (`worker/providers/openaiRealtime/closing.ts` until #1080); a test fails
 * if it changes.
 */
export const closingInstruction =
  "Speak only the following closing message, verbatim. Do not add, omit, or rephrase any words. Do not ask a question, request confirmation, or call a tool.";

export const closingProcedureId = "closing";

/** The step label the closing's outputs are filed under: closing is a Lifecycle phase (D28). */
export const closingStep = "closing";

export function closingProcedure(farewell: Farewell): Procedure {
  // The wait for what plays is bounded by the closing's cutoff, not by an acknowledgement.
  const farewellSteps: readonly ProcedureStep[] =
    farewell.kind === "none"
      ? []
      : [
          { kind: "await", wait: "idle", timeoutMs: null },
          { kind: "respond_closing", sentence: farewell.text },
          { kind: "await", wait: "created", timeoutMs: acknowledgementMs },
        ];

  return procedure(closingProcedureId, [
    { kind: "update", turns: "closed" },
    { kind: "await", wait: "updates_acknowledged", timeoutMs: acknowledgementMs },
    { kind: "commit_input" },
    { kind: "await", wait: "input_settled", timeoutMs: inputSettleMs },
    ...farewellSteps,
  ]);
}

/** The closing reply, as package 7 asks for it. */
export function closingResponse(eventId: string, sentence: string): ClosingResponse {
  return {
    type: "response.create",
    event_id: eventId,
    response: {
      output_modalities: ["audio"],
      instructions: `${closingInstruction}\n\n${sentence}`,
      input: [],
      conversation: "auto",
      reasoning: { effort: "minimal" },
      tools: [],
      tool_choice: "none",
      metadata: { runtime_operation_id: closingProcedureId },
    },
  };
}
