/**
 * The Run's turn timing (#117): how long the agent took to answer each participant turn, from the
 * turn's end to the first audio of the reply that followed it, the same milestone on every
 * execution. It reads each pass as the host ran it: when it ran, the Run's phase once it is done,
 * the event it handled, what it filed in the Record, and the driver message it handled, whose
 * first audio, when it marks one, its execution names (`firstAudioOutput` in `execution.ts`).
 *
 * - A participant turn is the commit filed last since the previous turn ended, and it ends with
 *   the pass that handles `participant_turn_ended`. Each execution files its commit at its own
 *   time: Realtime in the pass that ends the turn, Gemini Live as soon as it hears the turn's
 *   first words, its turn's end then filing nothing new. A turn's end with no commit filed since
 *   the previous one ends nothing: an older commit never ends twice.
 * - A turn counts when its commit is not ignored, whichever pass filed it: leaked speech the Run
 *   does not allow (D9) never counts. It waits for the next first audio; a later turn that counts
 *   replaces it, so a reply is timed from the last turn it answers.
 * - The first audio of an output pairs with the turn waiting and clears it, so no turn is timed
 *   twice. With no turn waiting, as for the opening reply, it times nothing.
 * - Only passes after which the Run is live count. One after which it is not clears the commit
 *   and the turn waiting: a farewell in the closing is never timed against a turn of the live
 *   conversation.
 *
 * Both times are the passes' own, read from the host's clock, so every execution is timed alike:
 * from when the Run handled the turn's end to when it handled the reply's first audio. What it
 * waits on is kept in memory only: a restart loses it, and ends the Run, with no timing (R12). It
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

/** What the turn timing reads of one pass, as the host ran it (`PassResult` in `pass.ts`). */
type TimedPass<Raw> = Readonly<{
  /** When the pass ran, by the host's clock. */
  at: number;
  /** The Run's stored state once the pass is done. */
  stored: Readonly<{ lifecycle: Readonly<{ phase: Phase }> }>;
  /** The event the pass handled; null for none. */
  report: Readonly<{ event: RouteKey | null }>;
  /** What the pass filed in the Record; null when it changed nothing there. */
  recordChange: Readonly<{ fact: RecordFact | null }> | null;
  /** The driver message the pass handled, itself or one of its events; null for none. */
  message: Raw | null;
}>;

/** One timed turn, as `run.turn_timing` records it. */
type TurnTiming = DiagnosticPayload<"run.turn_timing">;

/** The commit filed last since the previous turn ended, as the Record has it. */
type Commit = Readonly<{ commitId: string; step: string; ignored: boolean }>;

/** A participant turn that counted, waiting for the first audio of the reply to it. */
type Waiting = Readonly<{ commitId: string; step: string; turnEndedAt: number }>;

export type TurnTimer<Raw> = Readonly<{
  /** Takes in one pass: the timing it completes, or null. */
  pass(pass: TimedPass<Raw>): TurnTiming | null;
}>;

/** A Run's turn timing, with its execution's first-audio match (`firstAudioOutput`). */
export function createTurnTimer<Raw>(
  firstAudioOutput: (raw: Raw) => string | null,
): TurnTimer<Raw> {
  let commit: Commit | null = null;
  let waiting: Waiting | null = null;

  return {
    pass({ at, stored, report, recordChange, message }) {
      if (stored.lifecycle.phase !== "live") {
        commit = null;
        waiting = null;

        return null;
      }

      const output = message === null ? null : firstAudioOutput(message);
      const turn = waiting;
      let timed: TurnTiming | null = null;

      if (output !== null && turn !== null) {
        waiting = null;
        timed = {
          commitId: turn.commitId,
          outputId: output,
          step: turn.step,
          turnEndedAt: turn.turnEndedAt,
          firstOutputAt: at,
          latencyMs: Math.max(0, at - turn.turnEndedAt),
        };
      }

      const fact = recordChange?.fact ?? null;

      // A commit filed again, as with the step of its end, stays ignored once it was (D9).
      if (fact?.kind === "participant_commit")
        commit = {
          commitId: fact.commitId,
          step: fact.step,
          ignored: fact.ignored || (commit?.commitId === fact.commitId && commit.ignored),
        };

      if (report.event === "participant_turn_ended") {
        if (commit !== null && !commit.ignored)
          waiting = { commitId: commit.commitId, step: commit.step, turnEndedAt: at };
        commit = null;
      }

      return timed;
    },
  };
}
