/**
 * The Run's diagnostic log: every record the Runtime records, kept in the Run's own Durable Object
 * storage, apart from the Run's state tables, so the records outlive the Run's memory. This
 * module is the log's one home: only it touches its table, and the rest of the Runtime can record
 * and cannot read. No Run decision, delivery or result depends on it, and a write that fails is
 * counted and dropped, never thrown.
 *
 * - **The table.** `diagnostic_log` holds one row per record, in the order recorded: its
 *   sequence as the key, its time, its kind, its version and its payload JSON, with no secondary
 *   index. Each kind and its version come from the closed catalog, or from the Run's execution's
 *   own declarations (`diagnosticCatalog.ts`); rows the log of #1271 wrote, before the catalog,
 *   have version 1.
 * - **Writing together.** Records wait in memory. The host writes them in the same synchronous
 *   step as a Run state write, so Cloudflare's single wait for durable storage covers both;
 *   without one, at most 2 seconds after the first waiting record, and at the end of the Run. A
 *   crash or restart loses at most those 2 seconds.
 * - **A ceiling of 10,000 rows per Run.** Later records are dropped and counted; the last row is
 *   kept for the Run's summary (`run.summary`), which says how many were dropped.
 * - **Retention.** The log has none of its own: it goes with everything else the object stored,
 *   when the object's purge is due (`alarm.ts`). The object then starts over with an empty log.
 *
 * The table is created with the first write, so an object that records nothing holds none.
 *
 * Nothing in the Runtime reads the log. Only the local Runtime's `/diagnostics` route does, for
 * the voice suite's evidence (`tests/voice/lab.ts`): its entry hosts the
 * log as `RunDiagnosticLog.readable`, which also provides `RunDiagnosticReader`, and production's
 * hosts it without one, so its route answers nothing.
 *
 * Piece: host
 * Implements: none
 * I/O: the Durable Object's SQLite storage, and a 2-second timer for the waiting records.
 */
import { Context, Effect, Layer, Schema } from "effect";
import type { DiagnosticKind } from "./diagnosticCatalog.ts";
import { diagnosticPageRows, type DiagnosticRow } from "./diagnosticPage.ts";
import { HostPlatform } from "./services.ts";

/** The most rows one Run's log holds. */
const logCeiling = 10_000;

/** The longest a record waits in memory when no Run state write comes. */
const waitMs = 2_000;

/** The Run's summary, which keeps the log's last row past the ceiling. */
const summaryKind: DiagnosticKind = "run.summary";

/**
 * One record as the log keeps it: a kind the catalog or the Run's execution declares, at its
 * declared version, and its payload's JSON.
 */
type LoggedRecord = Readonly<{ at: number; kind: string; version: number; payload: string }>;

/** What the log did for the Run in this life of its object, for the Run's summary. */
type LogTally = Readonly<{
  /** Rows the log holds, from every life of the object. */
  rowsWritten: number;
  failedWrites: number;
  droppedRecords: number;
}>;

export type DiagnosticLogService = Readonly<{
  /** Keeps one record until the next write, or counts it dropped past the ceiling. */
  record(entry: LoggedRecord): void;
  /** Writes the waiting records now, as one transaction; a failure is counted, never thrown. */
  write(): void;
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

/** The log of the object's Run, and the reader the local `/diagnostics` route may be given. */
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
  let rows = 0;
  let closed = false;

  const read = attempt("The Run's diagnostic log could not be read; it records nothing", () => {
    created =
      sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'diagnostic_log'")
        .toArray().length > 0;

    if (created)
      rows = decodeRows(sql.exec("SELECT MAX(seq) AS rows FROM diagnostic_log").toArray());
  });

  if (!read) closed = true;

  const pending: LoggedRecord[] = [];
  /** Records the log took in, written or waiting, from every life of the object. */
  let admitted = rows;
  let failedWrites = 0;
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
      failedWrites += 1;

      return;
    }

    created = true;
    rows += batch.length;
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
    record(entry) {
      if (closed) return;
      const room = entry.kind === summaryKind ? logCeiling : logCeiling - 1;

      if (admitted >= room) {
        droppedRecords += 1;

        return;
      }

      admitted += 1;
      pending.push(entry);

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
    tally: () => ({ rowsWritten: rows, failedWrites, droppedRecords }),
    reset() {
      generation += 1;
      pending.length = 0;
      waiting = false;
      closed = false;
      created = false;
      rows = 0;
      admitted = 0;
      failedWrites = 0;
      droppedRecords = 0;
    },
  });

  return { log, reader };
});

export class RunDiagnosticLog extends Context.Service<RunDiagnosticLog, DiagnosticLogService>()(
  "runtime-core/host/RunDiagnosticLog",
) {
  static readonly make = Effect.map(openLog, ({ log }) => log);

  static readonly layer = Layer.effect(RunDiagnosticLog, RunDiagnosticLog.make);

  /** The log, with the reader the local Runtime's `/diagnostics` route reads it through. */
  static readonly readable = Layer.effectContext(
    Effect.map(openLog, ({ log, reader }) =>
      Context.make(RunDiagnosticLog, log).pipe(Context.add(RunDiagnosticReader, reader)),
    ),
  );
}
