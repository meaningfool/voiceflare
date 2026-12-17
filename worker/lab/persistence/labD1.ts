// Lab's Runs (#1328): each Run Lab allocated, its saved Start, its transcript snapshot and what its
// page reads of it.
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlClient } from "effect/sql";
import { applicationStartupBudgetMs as labStartupBudgetMs } from "../../shared/contracts/runtimeLifecyclePolicy.ts";
import {
  isRuntimeTranscriptPayload,
  runtimeEndReasons,
  runtimeTerminalOutcomes,
  type RuntimeEndReason,
  type RuntimeTerminalOutcome,
  type RuntimeTranscriptSnapshot,
  type RuntimeTranscriptSnapshotRef,
  type RuntimeTranscriptPayload,
  type SnapshotReceipt,
} from "../../shared/runtimeControllerCallback.ts";
import {
  canonicalizeRuntimeTranscript,
  matchesTranscriptSnapshotIdentity,
} from "../../shared/runtimeTranscriptSnapshot.ts";
import { getLabTerminalResult } from "./labTerminalResults.ts";
import { labTranscriptDigest } from "./labTranscriptDigest.ts";
import type { RuntimeTerminalResult } from "../../shared/contracts/runtimeTerminalResult.ts";
import { languageTagSchema } from "../../shared/contracts/languages.ts";
import {
  LabDatabaseUnavailable,
  selectFirst,
  selectRows,
  write,
  type LabStatements,
} from "./labDatabase.ts";

const emptyTranscriptJson = JSON.stringify({ turns: [] });
const labRunListLimit = 100;

export type PromptProvenance = Readonly<{
  promptId: string;
  promptFileName?: string;
  contentHash: string;
}>;

export type LabRunSummary = Readonly<{
  runId: string;
  startedAt: number;
  endedAt?: number;
  outcome?: RuntimeTerminalOutcome;
  endReason?: RuntimeEndReason;
  transcriptTurnCount: number;
}>;

export type LabRun = LabRunSummary &
  Readonly<{
    transcript: RuntimeTranscriptPayload;
    executionModel?: string;
    maxOutputTokens?: number | "inf";
    terminalResult?: RuntimeTerminalResult;
  }>;

type CreateLabRunOptions = Readonly<{
  startAttempt?: Readonly<{ attemptId: string; requestJson: string }>;
  promptProvenance?: PromptProvenance;
  /**
   * Mints the identifier of a Run its Start's attempt does not name: the platform's
   * `crypto.randomUUID` unless a caller gives another.
   */
  mintRunId?: () => string;
}>;

type LabTranscriptSnapshotRow = Readonly<{
  endedAt: number | null;
  outcome: string | null;
  endReason: string | null;
  transcriptJson: string;
  storedSnapshot: RuntimeTranscriptSnapshotRef | null;
}>;

type LabRunSummaryDraft = {
  runId: string;
  startedAt: number;
  endedAt?: number;
  outcome?: RuntimeTerminalOutcome;
  endReason?: RuntimeEndReason;
  transcriptTurnCount: number;
};

/** A Start's attempt retried with a different request than the one Lab allocated its Run for. */
export class LabStartAttemptConflict extends Data.TaggedError("LabStartAttemptConflict") {}

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Timestamp = Schema.Finite;

/** A stored output cap: a count of tokens up to 4096, or `inf`. */
const MaxOutputTokens = Schema.Union([
  Schema.Literal("inf"),
  Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 4096 })),
]);

/** A Run as its page reads it, from the columns Lab stores. */
const LabRunRow = Schema.Struct({
  run_id: Schema.String,
  started_at: Timestamp,
  ended_at: Schema.NullOr(Timestamp),
  outcome: Schema.NullOr(Schema.Literals(runtimeTerminalOutcomes)),
  end_reason: Schema.NullOr(Schema.Literals(runtimeEndReasons)),
  transcript_json: Schema.NullOr(Schema.String),
  execution_model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  max_output_tokens: Schema.optionalKey(Schema.NullOr(MaxOutputTokens)),
});

type LabRunRow = typeof LabRunRow.Type;

/** A Run's stored transcript snapshot: none, or all three of its columns. */
const TranscriptSnapshotRow = Schema.Struct({
  ended_at: Schema.NullOr(Timestamp),
  outcome: Schema.NullOr(Schema.String),
  end_reason: Schema.NullOr(Schema.String),
  transcript_json: Schema.String,
  transcript_revision: Schema.NullOr(Count),
  transcript_digest: Schema.NullOr(Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/))),
  transcript_turn_count: Schema.NullOr(Count),
});

/** A stored transcript, read leniently: what is not a transcript reads as an empty one. */
const StoredTranscript = Schema.fromJsonString(
  Schema.Struct({ turns: Schema.Array(Schema.Unknown) }),
);

const decodeStoredTranscript = Schema.decodeUnknownOption(StoredTranscript);

const StartAttemptRow = Schema.Struct({ started_at: Count, start_request_json: Schema.String });

/**
 * Allocates a Run, started at the Clock's time, or finds the one its Start's attempt allocated
 * before. `created` says which: only the Start that allocated the Run may record its setup failure.
 */
export const createLabRun = ({
  promptProvenance,
  mintRunId = () => crypto.randomUUID(),
  startAttempt,
}: CreateLabRunOptions = {}): Effect.Effect<
  Readonly<{ runId: string; startedAt: number; created: boolean }>,
  LabDatabaseUnavailable | LabStartAttemptConflict,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const runId = `lab_${startAttempt?.attemptId ?? mintRunId()}`;
    const startedAt = yield* Clock.currentTimeMillis;
    const emptyTranscriptDigest = yield* labTranscriptDigest({ turns: [] });

    const inserted = yield* write(
      `INSERT INTO lab_runs (
        run_id,
        started_at,
        prompt_provenance_json,
        transcript_json,
        transcript_revision,
        transcript_digest,
        transcript_turn_count,
        startup_expires_at,
        start_request_json
      ) VALUES (?, ?, ?, ?, 0, ?, 0, ?, ?) ON CONFLICT(run_id) DO NOTHING RETURNING run_id`,
      [
        runId,
        startedAt,
        promptProvenance === undefined ? null : JSON.stringify(promptProvenance),
        emptyTranscriptJson,
        emptyTranscriptDigest,
        startedAt + labStartupBudgetMs,
        startAttempt?.requestJson ?? null,
      ],
    );

    const created = inserted > 0;

    if (startAttempt === undefined) return { runId, startedAt, created };

    const retained = yield* selectFirst(
      StartAttemptRow,
      "SELECT started_at, start_request_json FROM lab_runs WHERE run_id = ?",
      [runId],
    );

    if (retained === null)
      return yield* new LabDatabaseUnavailable({ reason: "lab_start_attempt_missing" });

    if (retained.start_request_json !== startAttempt.requestJson)
      return yield* new LabStartAttemptConflict();

    return { runId, startedAt: retained.started_at, created };
  });

/**
 * Stores a transcript revision newer than the one Lab holds, and answers Runtime's version 2
 * receipt; null for a Run Lab does not hold.
 */
export const persistLabRunTranscriptSnapshot = ({
  runId,
  snapshot,
}: Readonly<{
  runId: string;
  snapshot: RuntimeTranscriptSnapshot;
}>): LabStatements<SnapshotReceipt | null> =>
  Effect.gen(function* () {
    // Its callback's decode and Lab's check of its digest come first: a snapshot that breaks its
    // own identity is a defect here.
    if (snapshot.turnCount !== snapshot.transcript.turns.length)
      return yield* Effect.die(new Error("invalid_runtime_transcript_turn_count"));

    if ((yield* labTranscriptDigest(snapshot.transcript)) !== snapshot.digest)
      return yield* Effect.die(new Error("invalid_runtime_transcript_digest"));
    const canonicalTranscriptJson = canonicalizeRuntimeTranscript(snapshot.transcript);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const existing = yield* getLabTranscriptSnapshotRow(runId);

      if (existing === null) return null;

      if (existing.storedSnapshot === null) return labSnapshotReceipt("conflict", null, false);

      const requestedReference = {
        revision: snapshot.revision,
        digest: snapshot.digest,
        turnCount: snapshot.turnCount,
      } satisfies RuntimeTranscriptSnapshotRef;

      const requestedMatches = matchesTranscriptSnapshotIdentity(
        existing.storedSnapshot,
        requestedReference,
      );

      if (existing.endedAt !== null) {
        return labSnapshotReceipt(
          requestedMatches &&
            matchesCanonicalTranscriptJson(existing.transcriptJson, canonicalTranscriptJson)
            ? "idempotent"
            : "sealed",
          existing.storedSnapshot,
          requestedMatches,
        );
      }

      if (snapshot.revision < existing.storedSnapshot.revision)
        return labSnapshotReceipt("stale", existing.storedSnapshot, false);

      if (snapshot.revision === existing.storedSnapshot.revision) {
        return labSnapshotReceipt(
          requestedMatches &&
            matchesCanonicalTranscriptJson(existing.transcriptJson, canonicalTranscriptJson)
            ? "idempotent"
            : "conflict",
          existing.storedSnapshot,
          requestedMatches,
        );
      }

      const written = yield* write(
        `UPDATE lab_runs
         SET transcript_json = ?,
             transcript_revision = ?,
             transcript_digest = ?,
             transcript_turn_count = ?
         WHERE run_id = ?
           AND ended_at IS NULL
           AND transcript_revision IS NOT NULL
           AND transcript_digest IS NOT NULL
           AND transcript_turn_count IS NOT NULL
           AND transcript_revision < ?
         RETURNING run_id`,
        [
          canonicalTranscriptJson,
          snapshot.revision,
          snapshot.digest,
          snapshot.turnCount,
          runId,
          snapshot.revision,
        ],
      );

      if (written > 0) {
        const stored = yield* getLabTranscriptSnapshotRow(runId);

        return stored === null
          ? null
          : labSnapshotReceiptAfterWrite(requestedReference, stored.storedSnapshot);
      }
    }

    const stored = yield* getLabTranscriptSnapshotRow(runId);

    return stored === null ? null : labSnapshotReceipt("conflict", stored.storedSnapshot, false);
  });

/**
 * Ends a Run whose Start Lab never dispatched and which has no transcript, as its page asks. The
 * same write fails its pending start, decided at the Clock's time rather than the page's, so a Start
 * not yet sent can no longer be sent or succeed.
 */
export const recordLabRunSetupFailureEnd = ({
  runId,
  endedAt,
}: Readonly<{ runId: string; endedAt: number }>): LabStatements<boolean> =>
  Effect.gen(function* () {
    const decidedAt = yield* Clock.currentTimeMillis;

    const changed = yield* write(
      `UPDATE lab_runs
       SET ended_at = ?, outcome = 'failed', end_reason = 'runtime_failed',
           startup_decided_at = CASE WHEN startup_status = 'pending' THEN ? ELSE startup_decided_at END,
           startup_reason = CASE WHEN startup_status = 'pending' THEN 'definitive_setup_failure' ELSE startup_reason END,
           startup_status = CASE WHEN startup_status = 'pending' THEN 'failed' ELSE startup_status END
       WHERE run_id = ?
         AND ended_at IS NULL
         AND terminal_result_json IS NULL
         AND runtime_dispatch_intent_at IS NULL
         AND transcript_revision = 0
         AND transcript_turn_count = 0
       RETURNING run_id`,
      [endedAt, decidedAt, runId],
    );

    return changed > 0;
  });

/** The most recent Runs, newest first. */
export const listLabRuns = (): LabStatements<LabRunSummary[]> =>
  Effect.map(
    selectRows(
      LabRunRow,
      `SELECT
        run_id,
        started_at,
        ended_at,
        outcome,
        end_reason,
        transcript_json
      FROM lab_runs
      ORDER BY started_at DESC
      LIMIT ?`,
      [labRunListLimit],
    ),
    (rows) => rows.map(toLabRunListItem),
  );

/** A Run as its page reads it, with its terminal result once it has one. */
export const getLabRun = (runId: string): LabStatements<LabRun | null> =>
  Effect.gen(function* () {
    const row = yield* selectFirst(
      LabRunRow,
      `SELECT
        run_id,
        started_at,
        ended_at,
        outcome,
        end_reason,
        transcript_json,
        execution_model,
        max_output_tokens
      FROM lab_runs
      WHERE run_id = ?`,
      [runId],
    );

    if (row === null) return null;

    // Each interviewer reply's output tokens are its turn's own, since #1273.
    const detail = toLabRunDetail(row);
    const terminalResult = yield* getLabTerminalResult(runId);

    return terminalResult === null ? detail : { ...detail, terminalResult };
  });

const SavedStartRequestRow = Schema.Struct({ start_request_json: Schema.NullOr(Schema.String) });

const Json = Schema.Json;

/**
 * The caller's saved Start request without its connection exchange, attempt identity or prompt
 * provenance: the selection, inputs, execution settings, interruption setting and language the
 * Run was admitted with, its language as any language tag. Stored state: a request that no longer
 * holds this contract fails. A request saved before #108 may name a reasoning effort beside its
 * settings, and none may name its settings or its language, which every later one names.
 */
const SavedStartRequest = Schema.fromJsonString(
  Schema.Struct({
    profile: Schema.NonEmptyString,
    selection: Schema.Struct({
      conversation: Schema.Struct({ id: Schema.String, version: Schema.Int }),
      execution: Schema.Struct({ id: Schema.String, version: Schema.Int }),
    }),
    agentInput: Json,
    reasoningEffort: Schema.optionalKey(Json),
    executionSettings: Schema.optionalKey(Json),
    interruption: Schema.optionalKey(Schema.Literals(["allowed", "not_allowed"])),
    language: Schema.optionalKey(languageTagSchema),
  }),
);

const decodeSavedStartRequest = Schema.decodeUnknownEffect(SavedStartRequest);

export type LabStartRequest = typeof SavedStartRequest.Type;

/** The Start a Run was admitted with, or null when Lab saved none. */
export const getLabStartRequest = (runId: string): LabStatements<LabStartRequest | null> =>
  Effect.gen(function* () {
    const row = yield* selectFirst(
      SavedStartRequestRow,
      "SELECT start_request_json FROM lab_runs WHERE run_id = ?",
      [runId],
    );

    if (row?.start_request_json === undefined || row.start_request_json === null) return null;

    return yield* decodeSavedStartRequest(row.start_request_json).pipe(
      Effect.mapError(() => new LabDatabaseUnavailable({ reason: "invalid_lab_start_request" })),
    );
  });

/**
 * Keeps the model and output cap the Run's provider confirmed, which the run page shows with its
 * usage per reply, from the settings summary of Runtime's Start reply. An execution that sets no
 * output cap, such as Gemini Live, reports its model alone, and the Run keeps no cap.
 */
export const recordLabRunSettings = ({
  runId,
  settingsSummary,
}: Readonly<{
  runId: string;
  settingsSummary: Readonly<Record<string, unknown>>;
}>): LabStatements<void> => {
  const model = settingsSummary.model;
  const cap = settingsSummary.maxOutputTokens;

  return typeof model === "string" &&
    (cap === undefined || cap === "inf" || (typeof cap === "number" && Number.isSafeInteger(cap)))
    ? Effect.asVoid(
        write(
          `UPDATE lab_runs SET execution_model = ?, max_output_tokens = ? WHERE run_id = ? RETURNING run_id`,
          [model, cap === undefined ? null : String(cap), runId],
        ),
      )
    : Effect.void;
};

const RunIdRow = Schema.Struct({ run_id: Schema.String });

/** Whether Lab holds the Run. */
export const labRunExists = (runId: string): LabStatements<boolean> =>
  Effect.map(
    selectFirst(RunIdRow, "SELECT run_id FROM lab_runs WHERE run_id = ?", [runId]),
    (row) => row !== null,
  );

function toLabRunListItem(row: LabRunRow): LabRunSummary {
  const summary: LabRunSummaryDraft = {
    runId: row.run_id,
    startedAt: row.started_at,
    transcriptTurnCount: parseTranscript(row.transcript_json).turns.length,
  };

  if (row.ended_at !== null) summary.endedAt = row.ended_at;

  if (row.outcome !== null) summary.outcome = row.outcome;

  if (row.end_reason !== null) summary.endReason = row.end_reason;

  return summary;
}

type MutableLabRun = { -readonly [Key in keyof LabRun]: LabRun[Key] };

function toLabRunDetail(row: LabRunRow): LabRun {
  const detail: MutableLabRun = {
    ...toLabRunListItem(row),
    transcript: parseTranscript(row.transcript_json),
  };

  if (row.execution_model !== undefined && row.execution_model !== null)
    detail.executionModel = row.execution_model;

  if (row.max_output_tokens !== undefined && row.max_output_tokens !== null)
    detail.maxOutputTokens = row.max_output_tokens;

  return detail;
}

/** The Run's stored transcript snapshot, with what its sealing reads. */
export const getLabTranscriptSnapshotRow = (
  runId: string,
): LabStatements<LabTranscriptSnapshotRow | null> =>
  Effect.flatMap(
    selectFirst(
      TranscriptSnapshotRow,
      `SELECT
        ended_at,
        outcome,
        end_reason,
        transcript_json,
        transcript_revision,
        transcript_digest,
        transcript_turn_count
      FROM lab_runs
      WHERE run_id = ?`,
      [runId],
    ),
    (row) => {
      if (row === null) return Effect.succeed(null);
      const identity = [row.transcript_revision, row.transcript_digest, row.transcript_turn_count];

      // A snapshot is stored whole or not at all.
      if (identity.some((value) => value === null) && identity.some((value) => value !== null))
        return Effect.fail(
          new LabDatabaseUnavailable({ reason: "invalid_lab_transcript_identity" }),
        );

      return Effect.succeed({
        endedAt: row.ended_at,
        outcome: row.outcome,
        endReason: row.end_reason,
        transcriptJson: row.transcript_json,
        storedSnapshot:
          row.transcript_revision === null ||
          row.transcript_digest === null ||
          row.transcript_turn_count === null
            ? null
            : {
                revision: row.transcript_revision,
                digest: row.transcript_digest,
                turnCount: row.transcript_turn_count,
              },
      });
    },
  );

function labSnapshotReceipt(
  status: SnapshotReceipt["status"],
  storedSnapshot: RuntimeTranscriptSnapshotRef | null,
  requestedMatches: boolean,
): SnapshotReceipt {
  return {
    version: 2,
    status,
    storedSnapshot,
    requestedMatches,
  };
}

function labSnapshotReceiptAfterWrite(
  requestedSnapshot: RuntimeTranscriptSnapshotRef,
  storedSnapshot: RuntimeTranscriptSnapshotRef | null,
): SnapshotReceipt {
  const requestedMatches = matchesTranscriptSnapshotIdentity(storedSnapshot, requestedSnapshot);

  return labSnapshotReceipt(
    requestedMatches
      ? "stored"
      : storedSnapshot !== null && storedSnapshot.revision > requestedSnapshot.revision
        ? "stale"
        : "conflict",
    storedSnapshot,
    requestedMatches,
  );
}

function parseTranscript(json: string | null): RuntimeTranscriptPayload {
  return Option.getOrElse(decodeStoredTranscript(json), () => ({ turns: [] }));
}

function matchesCanonicalTranscriptJson(stored: string, requested: string): boolean {
  const parsed = decodeStoredTranscript(stored);

  return (
    Option.isSome(parsed) &&
    isRuntimeTranscriptPayload(parsed.value, { requireTranscriptTurns: true }) &&
    canonicalizeRuntimeTranscript(parsed.value) === requested
  );
}
