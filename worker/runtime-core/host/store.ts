/**
 * The Run's storage, in the Durable Object's SQLite: one row for the accepted Start, one small
 * row for the Lifecycle (its phase, its timers and the execution handle), and each Record change
 * a pass filed appended as its own row, so the cost of a pass does not grow with the conversation
 *. A pass that changed stored state writes one transaction holding only what changed
 *. The Record is rebuilt after a restart by replaying its changes on an empty Record.
 *
 * Each table is created with the first row it holds, in the write's own transaction, so an object
 * that stored nothing holds none, whatever was read of it.
 *
 * `run_purge` holds when the object's whole storage is deleted (`alarm.ts`), one unversioned row:
 * every later version of Runtime must read it, even over a Run it can no longer decode. A row that
 * does not decode is due at once, so that no object keeps its storage for good.
 *
 * The store counts what it saves for the Run: each transaction or statement that writes, the bytes
 * of the rows it holds, and the rows the storage says it wrote, which Cloudflare bills, so the Run's
 * summary can report its cost.
 *
 * Every row is read through its versioned codec (`storedState.ts`). A row that does not decode
 * is reported with its shape, the version it claims and the reason; nothing is repaired, and the
 * host ends that Run as `runtime_failed`. The Start and the call each decode on their
 * own: a row that does not decode costs neither of them, so the Run's call is still hung up and
 * its delivery target still told of its end. Whether a call row is stored at all, decodable or
 * not, tells whether the Run got its provider call, and so whether it may have gone live.
 *
 * Piece: host
 * Implements: none
 * I/O: the Durable Object's SQLite storage.
 */
import { Context, Effect, Layer, Option, Schema } from "effect";
import type { LifecycleState } from "../lifecycle/lifecycle.ts";
import { createRecord, recordStep, type RecordInput } from "../record/record.ts";
import type { Stored } from "../run/pass.ts";
import { HostPlatform, type HostState } from "./services.ts";
import {
  claimedVersion,
  decodeStoredCall,
  decodeStoredFailure,
  decodeStoredLifecycle,
  decodeStoredRecordChange,
  decodeStoredStart,
  encodeCall,
  encodeFailure,
  encodeFence,
  encodeLifecycle,
  encodeRecordChange,
  encodeStart,
  refusalOf,
  type StoredCall,
  type StoredFailure,
  type StoredFence,
  type StoredKind,
  type StoredStart,
} from "./storedState.ts";

/** A stored row that does not decode: its shape, the version it claims and why. */
export type Undecodable = Readonly<{ kind: StoredKind; version: string; reason: string }>;

/** What a read of stored rows came to: what they hold, or the first row that does not decode. */
type Read<Owned> =
  | Readonly<{ value: Owned; undecodable: null }>
  | Readonly<{ value: null; undecodable: Undecodable }>;

/** What a Durable Object finds in its storage when it wakes. */
export type Loaded =
  | Readonly<{ kind: "empty" }>
  | Readonly<{
      kind: "run";
      start: StoredStart;
      stored: Stored;
      /** The Record's changes, in the order they were filed, from which it was rebuilt. */
      changes: readonly RecordInput[];
      call: StoredCall | null;
    }>
  | Readonly<{
      kind: "undecodable";
      undecodable: Undecodable;
      start: StoredStart | null;
      call: StoredCall | null;
      /** Whether a call row is stored, decodable or not: the Run got its provider call. */
      callStored: boolean;
    }>
  | Readonly<{
      kind: "failed";
      failure: StoredFailure;
      start: StoredStart | null;
      /** Whether a call row is stored, decodable or not: the Run got its provider call. */
      callStored: boolean;
    }>;

/**
 * What the store saved for the Run so far: its writes, their bytes and the largest, and the rows
 * its statements wrote, a table's creation and a purge's schedule included.
 */
type SaveTally = Readonly<{ saves: number; bytes: number; largest: number; rowsWritten: number }>;

/** One pass's write: the Lifecycle when it changed, the Record change when it changed. */
type PassWrite = Readonly<{
  lifecycle: LifecycleState | null;
  recordChange: RecordInput | null;
}>;

export type RunStoreService = Readonly<{
  load(): Loaded;
  /** The Run's creation: the Start, the first Lifecycle and the Record's first change. */
  create(start: StoredStart, stored: Stored, recordChange: RecordInput | null): number;
  /** One pass's write, as one transaction; returns the bytes written. Throws when it fails. */
  writePass(write: PassWrite): number;
  /** The Start with the reply its exchange answered, for a repeated exchange. */
  keepStart(start: StoredStart): void;
  keepCall(call: StoredCall): void;
  /** Ends a Run whose stored state no longer decodes, so it is never resumed. */
  keepFailure(failure: StoredFailure): void;
  /** Stores the acceptance fence: no later Start is accepted on this object. */
  keepFence(fence: StoredFence): void;
  /** Whether a fence is stored; its presence alone refuses a Start. */
  fenced(): boolean;
  /** What this object saved since it woke: each write, a transaction or a statement. */
  saved(): SaveTally;
  /** When the object's storage is to be deleted; null when no purge is scheduled. */
  purgeAt(): number | null;
  /**
   * Schedules the purge at `at`, unless one is: a schedule is never moved. Whether one is stored
   * now: a write that fails is logged, never thrown.
   */
  trySchedulePurge(at: number): Effect.Effect<boolean>;
  /** Cancels the purge scheduled, as a Run's creation does in its own transaction. */
  clearPurge(): void;
  /** Whether the object holds any table, the store's or another's, SQLite's and workerd's aside. */
  hasUserTables(): boolean;
  /** The object's storage was deleted behind the store: it forgets the tables and purge it knew. */
  reset(): void;
}>;

/** The columns of a table that holds one stored row at most. */
const singleRow = "(id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)";

/** Each of the store's tables, as it is created. */
const schema = {
  run_start: `CREATE TABLE IF NOT EXISTS run_start ${singleRow}`,
  run_lifecycle: `CREATE TABLE IF NOT EXISTS run_lifecycle ${singleRow}`,
  // Rows are only ever appended, so each takes the sequence after the last one's.
  run_record: "CREATE TABLE IF NOT EXISTS run_record (seq INTEGER PRIMARY KEY, row TEXT NOT NULL)",
  run_call: `CREATE TABLE IF NOT EXISTS run_call ${singleRow}`,
  run_failure: `CREATE TABLE IF NOT EXISTS run_failure ${singleRow}`,
  run_fence: `CREATE TABLE IF NOT EXISTS run_fence ${singleRow}`,
  run_purge:
    "CREATE TABLE IF NOT EXISTS run_purge (id INTEGER PRIMARY KEY CHECK (id = 1), purge_at INTEGER NOT NULL)",
} as const;

type Table = keyof typeof schema;

/** The tables that hold the Run's rows, each a stored kind's text (`storedState.ts`). */
type RowTable = Exclude<Table, "run_purge">;

type Sql = HostState["storage"]["sql"];

/** The names of the tables an object holds. */
const tableNames = (sql: Sql): Set<string> =>
  new Set(
    sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .flatMap(({ name }) => (typeof name === "string" ? [name] : [])),
  );

const decodePurgeRow = Schema.decodeUnknownOption(Schema.Struct({ purge_at: Schema.Finite }));

/** When a purge whose row does not decode is due: long past, and a time an alarm still takes. */
const dueAtOnce = 1;

/**
 * When the purge the object's storage holds is due, read before anything else of the object is
 * built (`purgeDueStorage` in `alarm.ts`); null when none is scheduled.
 */
export function storedPurgeAt(sql: Sql): number | null {
  if (!tableNames(sql).has("run_purge")) return null;
  const [row] = sql.exec("SELECT purge_at FROM run_purge WHERE id = 1").toArray();

  if (row === undefined) return null;

  return Option.match(decodePurgeRow(row), {
    onNone: () => dueAtOnce,
    onSome: ({ purge_at }) => purge_at,
  });
}

/**
 * A stored row's text. Each table keeps its rows as `row TEXT NOT NULL`, which the store writes as
 * text; a row that is not text was never written by the store, and is read as its value's text,
 * which no stored kind decodes, so it is undecodable like any other row (invariant 5).
 */
function storedText(row: SqlStorageValue | undefined): string {
  return typeof row === "string" ? row : String(row);
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- load() throws and catches it within its own synchronous reads; it never enters an Effect failure channel.
class RowUndecodable extends Error {
  readonly undecodable: Undecodable;
  constructor(undecodable: Undecodable) {
    super(undecodable.reason);
    this.undecodable = undecodable;
  }
}

export class RunStore extends Context.Service<RunStore, RunStoreService>()(
  "runtime-core/host/RunStore",
) {
  static readonly make = Effect.gen(function* () {
    const { ctx } = yield* HostPlatform;
    const storage = ctx.storage;

    // The tables the object holds and its purge, undefined until read: only the store creates its
    // tables and writes their rows, so it reads each once, not at every pass.
    let known: Set<string> | undefined;
    let purge: number | null | undefined;
    const tables = () => (known ??= tableNames(storage.sql));
    let tally: SaveTally = { saves: 0, bytes: 0, largest: 0, rowsWritten: 0 };

    /** Runs a statement that writes, counting the rows the storage says it wrote. */
    const exec = (query: string, ...bindings: SqlStorageValue[]) => {
      const { rowsWritten } = storage.sql.exec(query, ...bindings);
      tally = { ...tally, rowsWritten: tally.rowsWritten + rowsWritten };
    };

    /** Runs `write` in one transaction, which first creates those of `written` the object lacks. */
    const writing = (written: readonly Table[], write: () => void) => {
      const lacking = written.filter((table) => !tables().has(table));
      storage.transactionSync(() => {
        for (const table of lacking) exec(schema[table]);
        write();
      });

      // Once committed: a transaction that failed created none.
      for (const table of lacking) tables().add(table);
    };

    const rows = (table: RowTable): readonly string[] =>
      tables().has(table)
        ? storage.sql
            .exec(`SELECT row FROM ${table} ORDER BY ${table === "run_record" ? "seq" : "id"}`)
            .toArray()
            .map(({ row }) => storedText(row))
        : [];

    const single = (table: RowTable): string | null => rows(table)[0] ?? null;

    /** Counts one write of these bytes and returns them. */
    const counted = (bytes: number) => {
      tally = {
        ...tally,
        saves: tally.saves + 1,
        bytes: tally.bytes + bytes,
        largest: Math.max(tally.largest, bytes),
      };

      return bytes;
    };

    const put = (table: RowTable, row: string) =>
      exec(`INSERT OR REPLACE INTO ${table} (id, row) VALUES (1, ?)`, row);

    /** The next Record change, after the ones filed before it. */
    const append = (change: string) => exec("INSERT INTO run_record (row) VALUES (?)", change);

    /** One row written on its own, counted as one save. */
    const keep = (table: RowTable, row: string) => {
      writing([table], () => put(table, row));
      counted(row.length);
    };

    /** The purge is read again when next asked for, as the storage then holds it. */
    const clearPurge = () => {
      if (tables().has("run_purge")) exec("DELETE FROM run_purge");
      purge = undefined;
    };

    function decoded<Owned>(kind: StoredKind, row: string, decode: (raw: unknown) => Owned): Owned {
      try {
        return decode(row);
      } catch {
        throw new RowUndecodable({
          kind,
          version: versionOf(row),
          reason: refusalOf(kind, row),
        });
      }
    }

    return RunStore.of({
      load() {
        const failureRow = single("run_failure");
        const startRow = single("run_start");

        if (failureRow === null && startRow === null) return { kind: "empty" };
        // Each decodes on its own, so a row that does not decode costs neither of them.
        const start = read(() =>
          startRow === null ? null : decoded("start", startRow, decodeStoredStart),
        );

        const callRow = single("run_call");
        const callStored = callRow !== null;

        const call = read(() =>
          callRow === null ? null : decoded("call", callRow, decodeStoredCall),
        );

        if (failureRow !== null) {
          const failure = read(() => decoded("failure", failureRow, decodeStoredFailure));

          return failure.undecodable === null
            ? { kind: "failed", failure: failure.value, start: start.value, callStored }
            : {
                kind: "undecodable",
                undecodable: failure.undecodable,
                start: start.value,
                call: call.value,
                callStored,
              };
        }

        if (start.undecodable !== null)
          return {
            kind: "undecodable",
            undecodable: start.undecodable,
            start: null,
            call: call.value,
            callStored,
          };

        const kept = start.value;

        if (kept === null)
          return {
            kind: "undecodable",
            undecodable: { kind: "start", version: "unknown", reason: "missing" },
            start: null,
            call: call.value,
            callStored,
          };

        if (call.undecodable !== null)
          return {
            kind: "undecodable",
            undecodable: call.undecodable,
            start: kept,
            call: null,
            callStored,
          };

        const stored = read(() => {
          const lifecycleRow = single("run_lifecycle");

          if (lifecycleRow === null)
            throw new RowUndecodable({ kind: "lifecycle", version: "unknown", reason: "missing" });
          const lifecycle = decoded("lifecycle", lifecycleRow, decodeStoredLifecycle);

          const changes = rows("run_record").map((row) =>
            decoded("record_change", row, decodeStoredRecordChange),
          );

          return { lifecycle, record: changes.reduce(recordStep, createRecord()), changes };
        });

        if (stored.undecodable !== null)
          return {
            kind: "undecodable",
            undecodable: stored.undecodable,
            start: kept,
            call: call.value,
            callStored,
          };
        const { lifecycle, record, changes } = stored.value;

        return {
          kind: "run",
          start: kept,
          stored: { lifecycle, record },
          changes,
          call: call.value,
        };
      },
      create(start, stored, recordChange) {
        const startRow = encodeStart(start);
        const lifecycleRow = encodeLifecycle(stored.lifecycle);
        const change = recordChange === null ? null : encodeRecordChange(recordChange);
        writing(
          ["run_start", "run_lifecycle", ...(change === null ? [] : ["run_record" as const])],
          () => {
            put("run_start", startRow);
            put("run_lifecycle", lifecycleRow);

            if (change !== null) append(change);
            // The purge an earlier refused Start scheduled is not this Run's.
            clearPurge();
          },
        );

        return counted(startRow.length + lifecycleRow.length + (change?.length ?? 0));
      },
      writePass(write) {
        const lifecycle = write.lifecycle === null ? null : encodeLifecycle(write.lifecycle);
        const change = write.recordChange === null ? null : encodeRecordChange(write.recordChange);
        writing(
          [
            ...(lifecycle === null ? [] : ["run_lifecycle" as const]),
            ...(change === null ? [] : ["run_record" as const]),
          ],
          () => {
            if (lifecycle !== null) put("run_lifecycle", lifecycle);

            if (change !== null) append(change);
          },
        );

        return counted((lifecycle?.length ?? 0) + (change?.length ?? 0));
      },
      keepStart(start) {
        keep("run_start", encodeStart(start));
      },
      keepCall(call) {
        keep("run_call", encodeCall(call));
      },
      keepFailure(failure) {
        keep("run_failure", encodeFailure(failure));
      },
      keepFence(fence) {
        // The first fence stays: the first run id fenced is kept.
        const row = encodeFence(fence);
        writing(["run_fence"], () =>
          exec("INSERT OR IGNORE INTO run_fence (id, row) VALUES (1, ?)", row),
        );
        counted(row.length);
      },
      fenced() {
        return single("run_fence") !== null;
      },
      saved: () => tally,
      purgeAt() {
        if (purge === undefined) purge = storedPurgeAt(storage.sql);

        return purge;
      },
      trySchedulePurge: (at) =>
        Effect.suspend(() => {
          try {
            writing(["run_purge"], () =>
              exec("INSERT OR IGNORE INTO run_purge (id, purge_at) VALUES (1, ?)", at),
            );
            purge = undefined;

            return Effect.succeed(true);
          } catch (cause) {
            return Effect.as(
              Effect.logError("The purge of the Run's storage could not be scheduled", cause),
              false,
            );
          }
        }),
      clearPurge,
      hasUserTables: () =>
        storage.sql
          .exec(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' LIMIT 1",
          )
          .toArray().length > 0,
      reset() {
        known = undefined;
        purge = undefined;
      },
    });
  });

  static readonly layer = Layer.effect(RunStore, RunStore.make);
}

/** Reads stored rows: what they hold, or the first that does not decode. */
function read<Owned>(rowsRead: () => Owned): Read<Owned> {
  try {
    return { value: rowsRead(), undecodable: null };
  } catch (error) {
    if (!(error instanceof RowUndecodable)) throw error;

    return { value: null, undecodable: error.undecodable };
  }
}

/** The version a row claims, or `unknown` when it is not even a JSON object. */
function versionOf(row: string): string {
  try {
    return claimedVersion(row);
  } catch {
    return "unknown";
  }
}
