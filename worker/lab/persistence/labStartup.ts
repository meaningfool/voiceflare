// A Lab Run's start (#1328): pending until Runtime reports the Run live or its deadline passes,
// then decided once, and, for a failed start Lab had dispatched, the stop Runtime must acknowledge.
// Each statement decides from the row as it stands, so a decision is made once whoever asks first.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { selectFirst, write, type LabStatements } from "./labDatabase.ts";

const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A Lab Run's startup columns, as Lab stores them. */
const StartupRow = Schema.Struct({
  run_id: Schema.NonEmptyString,
  started_at: Timestamp,
  startup_expires_at: Timestamp,
  startup_status: Schema.Literals(["pending", "succeeded", "failed"]),
  startup_decided_at: Schema.NullOr(Timestamp),
  startup_reason: Schema.NullOr(Schema.String),
  runtime_dispatch_intent_at: Schema.NullOr(Timestamp),
  startup_stop_required: Schema.Literals([0, 1]),
  startup_stop_acknowledged_at: Schema.NullOr(Timestamp),
  startup_stop_retry_at: Schema.NullOr(Timestamp),
  startup_stop_attempt_count: Timestamp,
});

const startupState = (row: typeof StartupRow.Type) => ({
  runId: row.run_id,
  receivedAt: row.started_at,
  expiresAt: row.startup_expires_at,
  status: row.startup_status,
  decidedAt: row.startup_decided_at,
  reason: row.startup_reason,
  dispatchIntentAt: row.runtime_dispatch_intent_at,
  stopRequired: row.startup_stop_required === 1,
  stopAcknowledgedAt: row.startup_stop_acknowledged_at,
  stopRetryAt: row.startup_stop_retry_at,
  stopAttemptCount: row.startup_stop_attempt_count,
});

export type LabStartupState = ReturnType<typeof startupState>;

/** The Run's start as Lab stores it, or null for a Run Lab does not hold. */
export const getLabStartupState = (runId: string): LabStatements<LabStartupState | null> =>
  Effect.map(
    selectFirst(
      StartupRow,
      `SELECT run_id, started_at, startup_expires_at, startup_status,
    startup_decided_at, startup_reason, runtime_dispatch_intent_at, startup_stop_required,
    startup_stop_acknowledged_at, startup_stop_retry_at, startup_stop_attempt_count
    FROM lab_runs WHERE run_id = ?`,
      [runId],
    ),
    (row) => (row === null ? null : startupState(row)),
  );

/** Fails a pending start whose deadline has passed at `now`, then reads the Run's start. */
export const resolveOverdueLabStartup = (runId: string, now: number) =>
  Effect.andThen(
    write(
      `UPDATE lab_runs SET startup_status = 'failed', startup_decided_at = ?,
    startup_reason = 'deadline_expired', startup_stop_required = CASE WHEN runtime_dispatch_intent_at IS NULL THEN 0 ELSE 1 END
    WHERE run_id = ? AND startup_status = 'pending' AND ? >= startup_expires_at RETURNING run_id`,
      [now, runId, now],
    ),
    getLabStartupState(runId),
  );

/**
 * Decides a pending start. Success is decided by the database's own clock, before the deadline;
 * a start still pending past it fails as overdue.
 */
export const decideLabStartup = (
  input: Readonly<{ runId: string; decision: "succeeded" | "failed"; reason: string; now: number }>,
): LabStatements<LabStartupState | null> =>
  input.decision === "succeeded"
    ? Effect.gen(function* () {
        yield* write(
          `UPDATE lab_runs SET startup_status = 'succeeded', startup_decided_at = CAST(unixepoch('subsec') * 1000 AS INTEGER), startup_reason = ?
      WHERE run_id = ? AND startup_status = 'pending' AND ended_at IS NULL AND CAST(unixepoch('subsec') * 1000 AS INTEGER) < startup_expires_at RETURNING run_id`,
          [input.reason, input.runId],
        );
        const state = yield* getLabStartupState(input.runId);

        return state?.status === "pending"
          ? yield* resolveOverdueLabStartup(
              input.runId,
              Math.max(yield* Clock.currentTimeMillis, state.expiresAt),
            )
          : state;
      })
    : Effect.andThen(
        write(
          `UPDATE lab_runs SET startup_status = 'failed', startup_decided_at = ?, startup_reason = ?,
    startup_stop_required = CASE WHEN runtime_dispatch_intent_at IS NULL THEN 0 ELSE 1 END
    WHERE run_id = ? AND startup_status = 'pending' RETURNING run_id`,
          [input.now, input.reason, input.runId],
        ),
        getLabStartupState(input.runId),
      );

/**
 * Records that Lab is about to send the Run's Start, while its start is pending and in time and the
 * Run has not ended. Lab sends the Start only once this is recorded.
 */
export const recordLabRuntimeDispatchIntent = (runId: string, now: number) =>
  Effect.andThen(
    write(
      `UPDATE lab_runs SET runtime_dispatch_intent_at = COALESCE(runtime_dispatch_intent_at, ?)
    WHERE run_id = ? AND startup_status = 'pending' AND ended_at IS NULL AND ? < startup_expires_at RETURNING run_id`,
      [now, runId, now],
    ),
    resolveOverdueLabStartup(runId, now),
  );

/** Claims a stop attempt: its number, and when the next one is due if this one goes unanswered. */
export const recordLabStopAttempt = (
  input: Readonly<{ runId: string; retryAt: number; attemptCount: number }>,
): LabStatements<number> =>
  write(
    `UPDATE lab_runs SET startup_stop_retry_at = ?, startup_stop_attempt_count = ?
    WHERE run_id = ? AND startup_status = 'failed' AND startup_stop_required = 1 AND startup_stop_acknowledged_at IS NULL RETURNING run_id`,
    [input.retryAt, input.attemptCount, input.runId],
  );

/** Records Runtime's acknowledgement of the Run's required stop, once. */
export const acknowledgeLabRequiredStop = (runId: string, at: number): LabStatements<number> =>
  write(
    `UPDATE lab_runs SET startup_stop_acknowledged_at = COALESCE(startup_stop_acknowledged_at, ?), startup_stop_retry_at = NULL
    WHERE run_id = ? AND startup_status = 'failed' AND startup_stop_required = 1 RETURNING run_id`,
    [at, runId],
  );

export function toLabStartupDisposition(state: LabStartupState) {
  return {
    runId: state.runId,
    disposition: state.status,
    decidedAt: state.decidedAt,
    reason: state.reason,
    stopRequired: state.stopRequired,
  };
}
