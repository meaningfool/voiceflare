/**
 * The Run's turn timing (#117): how long the agent took to answer each participant turn, from the
 * turn's end to the first audio of the reply that followed it, the same milestone on every
 * execution. Each pass shows it the event it handled, what it filed in the Record, the Run's
 * phase once it is done, and, when its driver message marks the first audio of an agent output,
 * that output as its execution names it (`firstAudioOutput` in `execution.ts`).
 *
 * - A participant turn counts when its commit is filed and not ignored, in a pass after which the
 *   Run is live: leaked speech the Run does not allow (D9) never counts. It waits for the next
 *   first audio; a later turn that counts replaces it, so a reply is timed from the last turn it
 *   answers.
 * - The first audio of an output, in a pass after which the Run is live, pairs with the turn
 *   waiting and clears it, so no turn is timed twice. With no turn waiting, as for the opening
 *   reply, it times nothing.
 * - A pass after which the Run is not live clears the turn waiting: a farewell in the closing is
 *   never timed against a turn of the live conversation.
 *
 * Both times are the passes' own, read from the host's clock, so every execution is timed alike:
 * from when the Run handled the turn's end to when it handled the reply's first audio. The turn
 * waiting is kept in memory only: a restart loses it, and ends the Run, with no timing (R12). It
 * is a diagnostic, never Run state (D15).
 *
 * Piece: host
 * Implements: D15
 * I/O: none; the Run records what it returns (`hostedRun.ts`).
 */
import type { Phase } from "../lifecycle/phases.ts";
import type { RecordFact } from "../record/record.ts";
import type { RouteKey } from "../run/events.ts";
import type { DiagnosticPayload } from "./diagnosticCatalog.ts";

/** What one pass shows the turn timing. */
type TimedPass = Readonly<{
  /** When the pass ran, by the host's clock. */
  at: number;
  /** The Run's phase once the pass is done. */
  phase: Phase;
  /** The event the pass handled; null for none. */
  event: RouteKey | null;
  /** What the pass filed in the Record; null for nothing. */
  fact: RecordFact | null;
  /** The output whose first audio the pass's driver message marks; null for none. */
  firstOutput: string | null;
}>;

/** One timed turn, as `run.turn_timing` records it. */
type TurnTiming = DiagnosticPayload<"run.turn_timing">;

/** A participant turn that counted, waiting for the first audio of the reply to it. */
type Waiting = Readonly<{ commitId: string; step: string; turnEndedAt: number }>;

export type TurnTimer = Readonly<{
  /** Takes in one pass: the timing it completes, or null. */
  pass(pass: TimedPass): TurnTiming | null;
}>;

export function createTurnTimer(): TurnTimer {
  let waiting: Waiting | null = null;

  return {
    pass({ at, phase, event, fact, firstOutput }) {
      if (phase !== "live") {
        waiting = null;

        return null;
      }

      const turn = waiting;
      let timed: TurnTiming | null = null;

      if (firstOutput !== null && turn !== null) {
        waiting = null;
        timed = {
          commitId: turn.commitId,
          outputId: firstOutput,
          step: turn.step,
          turnEndedAt: turn.turnEndedAt,
          firstOutputAt: at,
          latencyMs: Math.max(0, at - turn.turnEndedAt),
        };
      }

      if (
        event === "participant_turn_ended" &&
        fact?.kind === "participant_commit" &&
        !fact.ignored
      )
        waiting = { commitId: fact.commitId, step: fact.step, turnEndedAt: at };

      return timed;
    },
  };
}
