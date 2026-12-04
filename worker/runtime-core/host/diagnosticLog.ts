/**
 * The Run's diagnostic log: every record the Runtime records, kept in the Run's own Durable Object
 * storage, apart from the Run's state tables, so the records outlive the Run's memory
 * (`docs/plans/runtime-diagnostics.md`, slice 1). This module is the log's one home: only it
 * touches its tables (`scripts/check-diagnostic-log.ts`), and the rest of the Runtime can record
 * and cannot read. No Run decision, delivery or result depends on it, and a write that fails is
 * counted and dropped, never thrown.
 *
 * - **The table.** `diagnostic_log` holds one row per record, in the order recorded: its
 *   sequence as the key, its time, its kind, its version and its payload JSON, with no secondary
 *   index. Each kind and its version come from the closed catalog (`diagnosticCatalog.ts`); rows
 *   the log of #1271 wrote, before the catalog, have version 1.
 * - **Writing together.** Records wait in memory. The host writes them in the same synchronous
 *   step as a Run state write, so Cloudflare's single wait for durable storage covers both;
 *   without one, at most 2 seconds after the first waiting record, and at the end of the Run. A
 *   crash or restart loses at most those 2 seconds.
 * - **A ceiling of 10,000 rows per Run.** Later records are dropped and counted; the last row is
 *   kept for the Run's summary (`interview.run_summary`), which says how many were dropped.
 * - **Retention.** 30 days after the Run's result is final, or after a Start was refused, the
 *   log expires: the Run's alarm wakes for it (`alarm.ts`), and the table is dropped in one
 *   statement. A small retention row remembers the expiry, so an expired log never opens again.
 *   A Run created after a refused Start keeps the log open until its own result is final.
 *
 * The tables are created with the first write, so an object that records nothing holds none.
 * `RunDiagnosticLog.off` records nothing at all: the Runtime's tests run once with it.
 *
 * Nothing in the Runtime reads the log. Only the local Runtime's `/diagnostics` route does, for
 * the voice suite's evidence (`docs/plans/runtime-diagnostics.md`, slice 4): its entry hosts the
 * log as `RunDiagnosticLog.readable`, which also provides `RunDiagnosticReader`, and production's
 * hosts it without one, so its route answers nothing.
 *
 * Piece: host
 * Implements: D15
 * I/O: the Durable Object's SQLite storage, and a 2-second timer for the waiting records.
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */
import { Context, Effect, Layer, Schema } from "effect";
import { versionOf, type DiagnosticKind } from "./diagnosticCatalog.ts";
import { diagnosticPageRows, type DiagnosticRow } from "./diagnosticPage.ts";
import { HostPlatform } from "./services.ts";

/** The most rows one Run's log holds. */
export const logCeiling = 10_000;

/** How long a log is kept after the Run's result is final or its Start was refused. */
export const retentionMs = 30 * 24 * 60 * 60 * 1_000;

/** The longest a record waits in memory when no Run state write comes. */
const waitMs = 2_000;

/** How long an expiry that failed to drop the log waits before it is tried again. */
const expiryRetryMs = 60 * 60 * 1_000;

/** The Run's summary, which keeps the log's last row past the ceiling. */
const summaryKind: DiagnosticKind = "interview.run_summary";

/** One record as the log keeps it: a declared kind, and its payload's JSON. */
export type LoggedRecord = Readonly<{ at: number; kind: DiagnosticKind; payload: string }>;

/** What the log did for the Run in this life of its object, for the Run's summary. */
export type LogTally = Readonly<{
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
  /** The Run's result is final, or its Start was refused, at `at`: the log expires 30 days on. */
  retainFrom(at: number): void;
  /** A Run was created: the log no longer expires until that Run's result is final. */
  keep(): void;
  /** When the log expires, for the alarm; null when it does not, or already did. */
  expiresAt(): number | null;
  /** Drops the log when it is due at `at`. */
  expire(at: number): void;
}>;

/** The log's rows after a sequence, for the local `/diagnostics` route alone. */
export type DiagnosticReaderService = Readonly<{
  /**
   * Writes the waiting records, then answers the rows after `after`, in order, at most a page of
   * them, and whether more follow; null when the object holds no log, or it expired.
   */
  rowsAfter(after: number): Readonly<{ rows: readonly DiagnosticRow[]; hasMore: boolean }> | null;
}>;

const createLog =
  "CREATE TABLE IF NOT EXISTS diagnostic_log (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL)";

const createRetention =
  "CREATE TABLE IF NOT EXISTS diagnostic_log_retention (id INTEGER PRIMARY KEY CHECK (id = 1), expires_at INTEGER, expired INTEGER NOT NULL)";

/** Which of the log's tables the object holds. */
const decodeTableRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);

const decodeTables = (rows: unknown) => new Set(decodeTableRows(rows).map(({ name }) => name));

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

/** The log's retention, as its one row holds it. */
const decodeRetentionRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ expires_at: Schema.NullOr(Schema.Finite), expired: Schema.Finite })),
);

/** The log's retention: when it expires, and whether it already did. */
const decodeRetention = (rows: unknown) => {
  const row = decodeRetentionRows(rows)[0];

  return { expiresAt: row?.expires_at ?? null, expired: row?.expired === 1 };
};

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
  let expiresAt: number | null = null;
  let expired = false;

  const read = attempt("The Run's diagnostic log could not be read; it records nothing", () => {
    const tables = decodeTables(
      sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('diagnostic_log', 'diagnostic_log_retention')",
        )
        .toArray(),
    );

    if (tables.has("diagnostic_log_retention")) {
      const retention = decodeRetention(
        sql.exec("SELECT expires_at, expired FROM diagnostic_log_retention WHERE id = 1").toArray(),
      );

      expiresAt = retention.expiresAt;
      expired = retention.expired;
    }

    if (tables.has("diagnostic_log")) {
      created = true;
      rows = decodeRows(sql.exec("SELECT MAX(seq) AS rows FROM diagnostic_log").toArray());
    }
  });

  if (!read) expired = true;

  const pending: LoggedRecord[] = [];
  /** Records the log took in, written or waiting, from every life of the object. */
  let admitted = rows;
  let failedWrites = 0;
  let droppedRecords = 0;
  let waiting = false;

  const write = () => {
    waiting = false;

    if (expired || pending.length === 0) return;
    const batch = pending.splice(0);

    const written = attempt(
      "A write of the Run's diagnostic log failed; its records are dropped",
      () =>
        storage.transactionSync(() => {
          if (!created) sql.exec(createLog);

          for (const { at, kind, payload } of batch)
            sql.exec(
              "INSERT INTO diagnostic_log (at, kind, version, payload) VALUES (?, ?, ?, ?)",
              at,
              kind,
              versionOf(kind),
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

  /** The retention row: when the log expires, and whether it did. */
  const keepRetention = (at: number | null, done: boolean) => {
    sql.exec(createRetention);
    sql.exec(
      "INSERT OR REPLACE INTO diagnostic_log_retention (id, expires_at, expired) VALUES (1, ?, ?)",
      at,
      done ? 1 : 0,
    );
  };

  const reader: DiagnosticReaderService = {
    rowsAfter(after) {
      write();

      if (expired || !created) return null;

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
      if (expired) return;
      const room = entry.kind === summaryKind ? logCeiling : logCeiling - 1;

      if (admitted >= room) {
        droppedRecords += 1;

        return;
      }

      admitted += 1;
      pending.push(entry);

      if (waiting) return;
      waiting = true;
      Effect.runForkWith(runtime)(Effect.andThen(Effect.sleep(waitMs), Effect.sync(write)));
    },
    write,
    tally: () => ({ rowsWritten: rows, failedWrites, droppedRecords }),
    retainFrom(at) {
      if (expired) return;
      const due = at + retentionMs;
      expiresAt = due;
      attempt("The Run's diagnostic log retention could not be kept", () =>
        keepRetention(due, false),
      );
    },
    keep() {
      if (expired || expiresAt === null) return;
      expiresAt = null;
      attempt("The Run's diagnostic log retention could not be kept", () =>
        keepRetention(null, false),
      );
    },
    expiresAt: () => (expired ? null : expiresAt),
    expire(at) {
      const due = expiresAt;

      if (expired || due === null || at < due) return;

      const dropped = attempt(
        "The Run's diagnostic log could not be dropped; it is tried again later",
        () =>
          storage.transactionSync(() => {
            sql.exec("DROP TABLE IF EXISTS diagnostic_log");
            keepRetention(due, true);
          }),
      );

      if (!dropped) {
        expiresAt = at + expiryRetryMs;

        return;
      }

      expired = true;
      pending.length = 0;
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

  /** A log that records nothing, keeps nothing and never wakes the alarm. */
  static readonly off = Layer.succeed(
    RunDiagnosticLog,
    RunDiagnosticLog.of({
      record: () => undefined,
      write: () => undefined,
      tally: () => ({ rowsWritten: 0, failedWrites: 0, droppedRecords: 0 }),
      retainFrom: () => undefined,
      keep: () => undefined,
      expiresAt: () => null,
      expire: () => undefined,
    }),
  );
}
