/**
 * Cascade's closing, built from the farewell (X6, #1025, R7). Input closes when closing starts
 * (D5): Carry out sends one speech-input finalization with the directive, so the last answer
 * settles and is filed before the closing. The closing procedure then waits for that settlement
 * and speaks a farewell sentence through speech output as written, with no model request,
 * under the identity the Lifecycle names, filed under the step label `closing` (D28). No closing
 * cuts the interviewer (D5, #1227): it starts once the reply in flight has been delivered to its
 * end, and the browser plays the farewell after it. With no farewell there is nothing to say:
 * the reply in flight, if any, is the closing's last output.
 *
 * Piece: executions/cascade
 * Implements: X6, R7, D5, D28
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */
import type { Farewell } from "../contract/directives.ts";
import { inputSettleMs, sentenceSteps } from "./procedures.ts";
import type { Procedure } from "./state.ts";

export const closingProcedureId = "closing";

/** The step label the closing's outputs are filed under: closing is a Lifecycle phase (D28). */
export const closingStep = "closing";

export function closingProcedure(farewell: Farewell, closingOutputId: string | null): Procedure {
  const farewellSteps =
    farewell.kind === "sentence" && closingOutputId !== null
      ? sentenceSteps(closingOutputId, farewell.text)
      : [];

  return {
    procedureId: closingProcedureId,
    outputId: farewell.kind === "sentence" ? closingOutputId : null,
    next: 0,
    armed: false,
    steps: [{ kind: "await", wait: "input_settled", timeoutMs: inputSettleMs }, ...farewellSteps],
  };
}
