// A Lab Run's terminal result (#1328): stored once, against the transcript snapshot it names, so a
// repeated delivery of the same result is idempotent and any other result conflicts.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  parseRuntimeTerminalResult,
  type RuntimeTerminalResult,
} from "../../shared/contracts/runtimeTerminalResult.ts";
import type {
  RuntimeEndReason,
  RuntimeTerminalOutcome,
} from "../../shared/runtimeControllerCallback.ts";
import { matchesTranscriptSnapshotIdentity } from "../../shared/runtimeTranscriptSnapshot.ts";
import { decideLabStartup } from "./labStartup.ts";
import { LabDatabaseUnavailable, selectFirst, write, type LabStatements } from "./labDatabase.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** The columns that hold a Lab Run's terminal result and its stored transcript snapshot. */
const TerminalRow = Schema.Struct({
  terminal_result_json: Schema.NullOr(Schema.String),
  transcript_revision: Schema.NullOr(Count),
  transcript_digest: Schema.NullOr(Schema.String),
  transcript_turn_count: Schema.NullOr(Count),
});

const terminalRow = (runId: string) =>
  selectFirst(
    TerminalRow,
    `SELECT terminal_result_json, transcript_revision, transcript_digest, transcript_turn_count FROM lab_runs WHERE run_id = ?`,
    [runId],
  );

/** A terminal result Lab stored, as stored state, which no longer holds its contract. */
const invalidStoredResult = () =>
  Effect.fail(new LabDatabaseUnavailable({ reason: "invalid_lab_terminal_result" }));

/** The stored result of `json`: its terminal result, or a failure when it breaks the contract. */
const storedResult = (json: string): LabStatements<RuntimeTerminalResult> =>
  Effect.flatMap(
    Effect.try({
      try: () => parseRuntimeTerminalResult(JSON.parse(json)),
      catch: () => new LabDatabaseUnavailable({ reason: "invalid_lab_terminal_result" }),
    }),
    (result) => (result === null ? invalidStoredResult() : Effect.succeed(result)),
  );

/** The Run's terminal result, or null while it has none or for a Run Lab does not hold. */
export const getLabTerminalResult = (runId: string): LabStatements<RuntimeTerminalResult | null> =>
  Effect.gen(function* () {
    const row = yield* terminalRow(runId);

    if (row?.terminal_result_json === undefined || row.terminal_result_json === null) return null;
    const result = yield* storedResult(row.terminal_result_json);

    return result.runId === runId ? result : yield* invalidStoredResult();
  });

/**
 * How Lab's Run list shows a Run's end, from its terminal result, with the end reason Runtime
 * names: a completed Run ended. An interrupted one ended when its participant left or never spoke
 * within the silence limit, and failed otherwise: it failed, or a provider failure ended its
 * closing, whose reason it keeps. A Run that failed to start, a Run whose stored state Runtime
 * lost, or an interrupted one whose result names no reason, as a Runtime released before
 * interrupted results named theirs sends, failed as `runtime_failed`.
 */
function labRunEnd(
  result: RuntimeTerminalResult,
): Readonly<{ outcome: RuntimeTerminalOutcome; reason: RuntimeEndReason }> {
  if (result.outcome === "completed") return { outcome: "ended", reason: result.reason };

  if (
    result.outcome === "failed_to_start" ||
    result.outcome === "lost" ||
    result.reason === undefined
  )
    return { outcome: "failed", reason: "runtime_failed" };

  return {
    outcome:
      result.reason === "participant_disconnected" || result.reason === "participant_silent"
        ? "ended"
        : "failed",
    reason: result.reason,
  };
}

export type LabTerminalResultStatus =
  | "completed"
  | "idempotent"
  | "snapshot_mismatch"
  | "completion_conflict";

/** Stores the Run's terminal result once; null for a Run Lab does not hold. */
export const persistLabTerminalResult = (
  result: RuntimeTerminalResult,
): LabStatements<LabTerminalResultStatus | null> =>
  Effect.gen(function* () {
    // A validated terminal result ends the pending startup opportunity even when its
    // matching Transcript has not arrived. Resolve this before any awaitable receipt
    // work so readiness cannot accept an already-known ending.
    const startup = yield* decideLabStartup({
      runId: result.runId,
      decision: "failed",
      reason: "terminal_result_received",
      now: yield* Clock.currentTimeMillis,
    });

    if (startup === null) return null;
    const json = JSON.stringify(result);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const row = yield* terminalRow(result.runId);

      if (row === null) return null;

      // A result that cannot vouch that the Run went live names no transcript to match.
      if (result.outcome === "completed" || result.outcome === "interrupted") {
        const snapshot =
          row.transcript_revision !== null &&
          row.transcript_digest !== null &&
          row.transcript_turn_count !== null
            ? {
                revision: row.transcript_revision,
                digest: row.transcript_digest,
                turnCount: row.transcript_turn_count,
              }
            : null;

        if (!matchesTranscriptSnapshotIdentity(snapshot, result.transcriptSnapshot))
          return "snapshot_mismatch";
      }

      if (row.terminal_result_json !== null) {
        const stored = yield* storedResult(row.terminal_result_json);

        return JSON.stringify(stored) === json ? "idempotent" : "completion_conflict";
      }

      const ref =
        result.outcome === "completed" || result.outcome === "interrupted"
          ? result.transcriptSnapshot
          : null;
      const end = labRunEnd(result);

      const written = yield* write(
        `UPDATE lab_runs SET terminal_result_json = ?, ended_at = ?, outcome = ?, end_reason = ?
      WHERE run_id = ? AND terminal_result_json IS NULL
      AND (? IS NULL OR (transcript_revision = ? AND transcript_digest = ? AND transcript_turn_count = ?))
      RETURNING run_id`,
        [
          json,
          result.endedAt,
          end.outcome,
          end.reason,
          result.runId,
          ref?.revision ?? null,
          ref?.revision ?? null,
          ref?.digest ?? null,
          ref?.turnCount ?? null,
        ],
      );

      if (written > 0) return "completed";
    }

    const row = yield* terminalRow(result.runId);

    if (row === null) return null;

    return row.terminal_result_json === json ? "completed" : "completion_conflict";
  });
