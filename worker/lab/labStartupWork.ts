// What Lab's startup deadline does for one Run each time it runs (#1328): it fails a start whose
// deadline passed, and, for a failed start Lab had dispatched, sends Runtime's required stop until
// Runtime acknowledges it. Each step decides from Lab's database as it stands, so running it twice
// changes nothing more than running it once: the stop attempt is claimed in the database before
// the call, and a start is decided and a terminal result stored once.
import { Clock, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { RequiredStopAcknowledgement } from "../shared/contracts/runtime.ts";
import { completeEmptyRuntimeUsage } from "../shared/contracts/runtimeTerminalResult.ts";
import type { LabDatabaseUnavailable } from "./persistence/labDatabase.ts";
import {
  acknowledgeLabRequiredStop,
  getLabStartupState,
  recordLabStopAttempt,
  resolveOverdueLabStartup,
  type LabStartupState,
} from "./persistence/labStartup.ts";
import { persistLabTerminalResult } from "./persistence/labTerminalResults.ts";

/** The longest wait between two stop attempts. */
export const stopRetryLimitMs = 10 * 60_000;

/** The wait after an unanswered stop attempt: 10 s, doubling, at most 10 minutes. */
export const stopRetryDelayMs = (attemptsBefore: number) =>
  Math.min(stopRetryLimitMs, 10_000 * 2 ** Math.min(Math.max(0, Math.floor(attemptsBefore)), 6));

/** One attempt at Runtime's required stop: its acknowledgement, or null without one. */
export type RequiredStop = (runId: string) => Effect.Effect<RequiredStopAcknowledgement | null>;

/**
 * Settles the Run's start as far as it can at `now`, and answers its start as it then stands; null
 * for a Run Lab does not hold.
 */
export const processLabStartupWork = (
  runId: string,
  now: number,
  stop: RequiredStop,
): Effect.Effect<LabStartupState | null, LabDatabaseUnavailable, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const state = yield* resolveOverdueLabStartup(runId, now);

    if (
      state === null ||
      state.status !== "failed" ||
      !state.stopRequired ||
      state.stopAcknowledgedAt !== null ||
      (state.stopRetryAt !== null && state.stopRetryAt > now)
    )
      return state;

    // The attempt is claimed before the call: a run that stops here retries at `retryAt`.
    yield* recordLabStopAttempt({
      runId,
      retryAt: now + stopRetryDelayMs(state.stopAttemptCount),
      attemptCount: state.stopAttemptCount + 1,
    });

    const acknowledgement = yield* stop(runId);

    if (acknowledgement?.runId === runId) {
      // Runtime fenced a Run it never accepted, so it will publish no result: Lab records the
      // failed start itself before retiring the stop. A failed write leaves the stop to retry.
      const resultOwned =
        acknowledgement.acceptance === "accepted" ||
        (yield* persistLabTerminalResult({
          runId,
          outcome: "failed_to_start",
          endedAt: yield* Clock.currentTimeMillis,
          runtimeUsage: completeEmptyRuntimeUsage,
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));

      // An uncertain acknowledgement write is resolved by the authoritative read below.
      if (resultOwned)
        yield* acknowledgeLabRequiredStop(runId, yield* Clock.currentTimeMillis).pipe(
          Effect.ignore,
        );
    }

    return yield* getLabStartupState(runId);
  });

/**
 * When the Run's start needs its next settlement: its deadline while pending, its next stop
 * attempt while a failed start's stop is unacknowledged, or never.
 */
export function nextLabStartupWake(state: LabStartupState, now: number): number | null {
  if (state.status === "pending") return state.expiresAt;

  if (state.status === "failed" && state.stopRequired && state.stopAcknowledgedAt === null)
    return state.stopRetryAt ?? now;

  return null;
}
