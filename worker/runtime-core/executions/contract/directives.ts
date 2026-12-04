/**
 * Directives as an execution receives them: what the Lifecycle requires of it. The closing
 * directive closes input and carries the farewell each execution builds its closing from and the
 * closing output's id, which the Lifecycle names. The output in flight always finishes first: no
 * closing cuts the interviewer (D5, #1227).
 * Ending's operations carry their attempt, also in their id, so an outcome for one attempt never
 * settles another. The Lifecycle declares the same union on its side; run/ hands one to the
 * other and the compiler checks that they agree.
 *
 * Piece: executions/contract
 * Implements: D5
 * Plan: ../../../../docs/plans/runtime-target-design.md#vocabulary
 */
/** The closing's last words: a known sentence, or none (#1025). */
export type Farewell = Readonly<{ kind: "sentence"; text: string }> | Readonly<{ kind: "none" }>;

export type EndingOperation =
  | "cancel_reply"
  | "stop_output"
  | "settle_last_answer"
  | "discard_later_input"
  | "release_session";

export type Directive =
  | Readonly<{
      kind: "close_input";
      farewell: Farewell;
      /** The identity the closing's output must carry, so its playback can be recognized. */
      closingOutputId: string | null;
    }>
  | Readonly<{
      kind: "ending_operation";
      directiveId: string;
      operation: EndingOperation;
      attempt: number;
      outputId: string | null;
    }>;
