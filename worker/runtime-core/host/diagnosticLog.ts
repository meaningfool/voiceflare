/**
 * The Run's diagnostic log: where every record the Runtime records goes. The Run hands each one
 * over with its run id, what its kind's declaration says of it (`diagnosticCatalog.ts`), its
 * sanitized payload and what it ran on (`DiagnosticLogContext`), and tells the log when to write what
 * waits (`write`) and when the Run settled (`flush`). The rest of the Runtime can record and cannot
 * read. No Run decision, delivery or result depends on it: a record it cannot keep is counted and
 * dropped, never thrown. A Runtime's entry may host another in its place
 * (`HostLayers.diagnosticLog`), such as one that ships the records elsewhere.
 *
 * There are two:
 *
 * - **Workers Logs**, production's (`workersLogs`): each `operational` record goes out at once as one
 *   JSON line, `{ service, runId, at, kind, version, payload }`, its payload an object whose fields
 *   Workers Logs indexes, on the console's output, or its error stream for an `error`
 *   (`telemetrySink.ts`). A `trace` record goes nowhere, and counts as nothing. It stores nothing in
 *   the Durable Object.
 * - **The Durable Object's storage**, the local Runtime's (`readable`): every record, of either
 *   visibility, in a table apart from the Run's state tables, so the records outlive the Run's
 *   memory. This module is that table's one home: only it touches it.
 *
 * What the local one does:
 *
 * - **The table.** `diagnostic_log` holds one row per record, in the order recorded: its
 *   sequence as the key, its time, its kind, its version and its payload JSON, with no secondary
 *   index. Each kind and its version come from the closed catalog, or from the Run's execution's
 *   own declarations; rows the log of #1271 wrote, before the catalog, have version 1.
 * - **Writing together.** Records wait in memory. The host writes them in the same synchronous
 *   step as a Run state write, so Cloudflare's single wait for durable storage covers both;
 *   without one, at most 2 seconds after the first waiting record, and as the Run settles. A
 *   crash or restart loses at most those 2 seconds.
 * - **A ceiling of 10,000 rows per Run.** Later records are dropped and counted; the last row is
 *   kept for the Run's summary (`run.summary`), which says how many were dropped.
 * - **Retention.** The log has none of its own: it goes with everything else the object stored,
 *   when the object's purge is due (`alarm.ts`). The object then starts over with an empty log.
 *
 * The table is created with the first write, so an object that records nothing holds none.
 *
 * Nothing in the Runtime reads the log. Only the local Runtime's `/diagnostics` route does, for
 * the voice suite's evidence (`tests/voice/lab.ts`), through the `RunDiagnosticReader` that
 * `readable` also provides; production has neither the table nor the reader, so its route answers
 * nothing.
 *
 * Piece: host
 * Implements: none
 * I/O: the console, or the Durable Object's SQLite storage and a 2-second timer for the waiting
 * records.
 */
import { Context, Effect, Layer, Schema } from "effect";
import type { DiagnosticData } from "../../shared/diagnosticPayload.ts";
import type {
  DiagnosticKind,
  DiagnosticSeverity,
  DiagnosticVisibility,
} from "./diagnosticCatalog.ts";
import { diagnosticPageRows, type DiagnosticRow } from "./diagnosticPage.ts";
import { HostPlatform } from "./services.ts";
import { consoleTelemetrySink, type TelemetryLogSink } from "./telemetrySink.ts";

/** The service each Workers Logs line names, which tells Runtime's from its application's. */
const serviceName = "voiceflare-runtime";

/** The most rows one Run's log holds. */
const logCeiling = 10_000;

/** The longest a record waits in memory when no Run state write comes. */
const waitMs = 2_000;

/** The Run's summary, which keeps the log's last row past the ceiling. */
const summaryKind: DiagnosticKind = "run.summary";

/** What a Run's records are about, apart from the records: null for what is not known. */
export type DiagnosticLogContext = Readonly<{
  /** The catalog id of the execution its Start chose. */
  executionId: string | null;
  /** The catalog id of the conversation its Start chose, which only that Start names. */
  conversationId: string | null;
  /** The version of the Worker that recorded it. */
  workerVersion: string | null;
}>;

/** One record as the Run hands it to its log. */
type DiagnosticRecord = Readonly<{
  /** The Run's, or the refused Start's; null for a failed Run that nothing stored names any more. */
  runId: string | null;
  at: number;
  /** A kind the catalog or the Run's execution declares, at its declared version. */
  kind: string;
  version: number;
  visibility: DiagnosticVisibility;
  severity: DiagnosticSeverity;
  /** An object, sanitized, of at most 4,000 bytes of JSON. */
  payload: DiagnosticData;
  context: DiagnosticLogContext;
}>;

/**
 * What became of the records handed over in this life of the object, for the Run's summary: each
 * one is emitted, failed or dropped, but those the log does not take, as Workers Logs' a `trace`.
 */
type LogTally = Readonly<{
  /** Those written to the log's table, or taken by Workers Logs. */
  emittedRecords: number;
  /** Those lost because their write, or their line, failed. */
  failedEmissions: number;
  /** Those lost to a limit of the log's own: the local one's ceiling. */
  droppedRecords: number;
}>;

/** The log as the Run uses it. None of it throws: nothing of the Run may depend on its log. */
export type DiagnosticLogService = Readonly<{
  /** Takes one record: it emits it, keeps it until the next write, or counts it dropped. */
  record(entry: DiagnosticRecord): void;
  /** Writes the waiting records now, as one transaction; a failure is counted, never thrown. */
  write(): void;
  /**
   * The Run settled, or a Start was refused with no Run: whatever waits goes out now, since nothing
   * may follow. A Run settles more than once, as its result freezes and once its delivery is over,
   * so it may be told again with nothing new; it is told again after a record that follows its last
   * settlement, as a settled Run's restart or a failed Start's, and before its object resets on a
   * write that latched. It returns at once: a log that ships its records leaves that to the host's
   * background work (`background.ts`).
   */
  flush(): void;
  tally(): LogTally;
  /**
   * The object's storage was deleted, the log with it: the log starts over, empty. What waited to
   * be written is dropped, and the timer it waited on writes nothing.
   */
  reset(): void;
}>;

/** The log's rows after a sequence, for the local `/diagnostics` route alone. */
export type DiagnosticReaderService = Readonly<{
  /**
   * Writes the waiting records, then answers the rows after `after`, in order, at most a page of
   * them, and whether more follow; null when the object holds no log.
   */
  rowsAfter(after: number): Readonly<{ rows: readonly DiagnosticRow[]; hasMore: boolean }> | null;
}>;

const createLog =
  "CREATE TABLE IF NOT EXISTS diagnostic_log (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL)";

/** The rows the log holds: its sequences have no gaps, since no row is ever deleted. */
const decodeCountRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ rows: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))) }),
  ),
);

const decodeRows = (rows: unknown) => decodeCountRows(rows)[0]?.rows ?? 0;

/** A page of the log's rows, as the table holds them. */
const decodeLogRows: (rows: unknown) => readonly DiagnosticRow[] = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      seq: Schema.Int.check(Schema.isGreaterThan(0)),
      at: Schema.Int,
      kind: Schema.String,
      version: Schema.Int,
      payload: Schema.String,
    }),
  ),
);

/** The reader of the Run's log, which only the local Runtime's `/diagnostics` route uses. */
export class RunDiagnosticReader extends Context.Service<
  RunDiagnosticReader,
  DiagnosticReaderService
>()("runtime-core/host/RunDiagnosticReader") {}

/** A record as the local log's table keeps it, its payload as JSON. */
type LoggedRecord = Omit<DiagnosticRow, "seq">;

/** The local log of the object's Run, and the reader the local `/diagnostics` route is given. */
const openLog = Effect.gen(function* () {
  const { ctx } = yield* HostPlatform;
  const runtime = yield* Effect.context<never>();
  const storage = ctx.storage;
  const sql = storage.sql;

  /** Runs one storage step; a failure is logged with its reason, never thrown. */
  const attempt = (failure: string, step: () => void): boolean => {
    try {
      step();

      return true;
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      Effect.runForkWith(runtime)(Effect.logWarning(failure, reason));

      return false;
    }
  };

  // What the object already holds, read once as it wakes. A log that cannot be read is closed:
  // diagnostics never stop a Run.
  let created = false;
  /** Records the log took in, written or waiting, from every life of the object. */
  let admitted = 0;
  let closed = false;

  const read = attempt("The Run's diagnostic log could not be read; it records nothing", () => {
    created =
      sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'diagnostic_log'")
        .toArray().length > 0;

    if (created)
      admitted = decodeRows(sql.exec("SELECT MAX(seq) AS rows FROM diagnostic_log").toArray());
  });

  if (!read) closed = true;

  const pending: LoggedRecord[] = [];
  let emittedRecords = 0;
  let failedEmissions = 0;
  let droppedRecords = 0;
  let waiting = false;
  /** The log's life: a timer set in one the object's purge ended writes nothing in the next. */
  let generation = 0;

  const write = () => {
    waiting = false;

    if (closed || pending.length === 0) return;
    const batch = pending.splice(0);

    const written = attempt(
      "A write of the Run's diagnostic log failed; its records are dropped",
      () =>
        storage.transactionSync(() => {
          if (!created) sql.exec(createLog);

          for (const { at, kind, version, payload } of batch)
            sql.exec(
              "INSERT INTO diagnostic_log (at, kind, version, payload) VALUES (?, ?, ?, ?)",
              at,
              kind,
              version,
              payload,
            );
        }),
    );

    if (!written) {
      failedEmissions += batch.length;

      return;
    }

    created = true;
    emittedRecords += batch.length;
  };

  const reader: DiagnosticReaderService = {
    rowsAfter(after) {
      write();

      if (closed || !created) return null;

      const rows = decodeLogRows(
        sql
          .exec(
            "SELECT seq, at, kind, version, payload FROM diagnostic_log WHERE seq > ? ORDER BY seq LIMIT ?",
            after,
            diagnosticPageRows + 1,
          )
          .toArray(),
      );

      return { rows: rows.slice(0, diagnosticPageRows), hasMore: rows.length > diagnosticPageRows };
    },
  };

  const log = RunDiagnosticLog.of({
    record({ at, kind, version, payload }) {
      if (closed) {
        failedEmissions += 1;

        return;
      }

      const room = kind === summaryKind ? logCeiling : logCeiling - 1;

      if (admitted >= room) {
        droppedRecords += 1;

        return;
      }

      admitted += 1;
      pending.push({ at, kind, version, payload: JSON.stringify(payload) });

      if (waiting) return;
      waiting = true;
      const life = generation;
      Effect.runForkWith(runtime)(
        Effect.andThen(
          Effect.sleep(waitMs),
          Effect.sync(() => {
            if (life === generation) write();
          }),
        ),
      );
    },
    write,
    flush: write,
    tally: () => ({ emittedRecords, failedEmissions, droppedRecords }),
    reset() {
      generation += 1;
      pending.length = 0;
      waiting = false;
      closed = false;
      created = false;
      admitted = 0;
      emittedRecords = 0;
      failedEmissions = 0;
      droppedRecords = 0;
    },
  });

  return { log, reader };
});

/** Production's log, over `sink`. */
const openWorkersLogs = (sink: TelemetryLogSink): DiagnosticLogService => {
  let emittedRecords = 0;
  let failedEmissions = 0;

  return {
    record({ runId, at, kind, version, visibility, severity, payload }) {
      if (visibility === "trace") return;
      const entry = { service: serviceName, runId, at, kind, version, payload };

      try {
        if (severity === "error") sink.error(entry);
        else sink.log(entry);
        emittedRecords += 1;
      } catch {
        failedEmissions += 1;
      }
    },
    // Each record went out as it was recorded: none waits.
    write: () => undefined,
    flush: () => undefined,
    tally: () => ({ emittedRecords, failedEmissions, droppedRecords: 0 }),
    reset() {
      emittedRecords = 0;
      failedEmissions = 0;
    },
  };
};

export class RunDiagnosticLog extends Context.Service<RunDiagnosticLog, DiagnosticLogService>()(
  "runtime-core/host/RunDiagnosticLog",
) {
  /** Workers Logs, through the console unless a test gives another sink. */
  static readonly workersLogs = (
    sink: TelemetryLogSink = consoleTelemetrySink,
  ): Layer.Layer<RunDiagnosticLog> =>
    Layer.sync(RunDiagnosticLog, () => RunDiagnosticLog.of(openWorkersLogs(sink)));

  /**
   * The log in the object's storage, with the reader the local Runtime's `/diagnostics` route reads
   * it through.
   */
  static readonly readable = Layer.effectContext(
    Effect.map(openLog, ({ log, reader }) =>
      Context.make(RunDiagnosticLog, log).pipe(Context.add(RunDiagnosticReader, reader)),
    ),
  );
}
