/**
 * The Run's storage, in the Durable Object's SQLite: one row for the accepted Start, one small
 * row for the Lifecycle (its phase, its timers and the execution handle), and each Record change
 * a pass filed appended as its own row, so the cost of a pass does not grow with the conversation
 * (D13). A pass that changed stored state writes one transaction holding only what changed
 * (R2, D15). The Record is rebuilt after a restart by replaying its changes on an empty Record.
 *
 * The tables are named for the Run (`run_*`). An object created before #76 holds them under their
 * former names, which the store renames in place when it opens, before it reads anything: the
 * object keeps its Run, and never looks empty with a Run stored.
 *
 * The store counts what it saves for the Run: each transaction or statement that writes, and the
 * bytes of the rows it holds, so the Run's summary can report its cost (D13).
 *
 * Every row is read through its versioned codec (`storedState.ts`). A row that does not decode
 * is reported with its shape, the version it claims and the reason; nothing is repaired, and the
 * host ends that Run as `runtime_failed` (D14, D21). The Start and the call each decode on their
 * own: a row that does not decode costs neither of them, so the Run's call is still hung up and
 * its delivery target still told of its end. Whether a call row is stored at all, decodable or
 * not, tells whether the Run got its provider call, and so whether it may have gone live.
 *
 * Piece: host
 * Implements: R2, R12, D13, D15, D30
 * I/O: the Durable Object's SQLite storage.
 */
import { Context, Effect, Layer } from "effect";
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

/** What the store saved for the Run so far: its writes, their bytes and the largest. */
type SaveTally = Readonly<{ saves: number; bytes: number; largest: number }>;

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
  /** What this object saved since it woke: each write, a transaction or a statement (D13). */
  saved(): SaveTally;
}>;

const schema = [
  "CREATE TABLE IF NOT EXISTS run_start (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS run_lifecycle (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS run_record (seq INTEGER PRIMARY KEY AUTOINCREMENT, row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS run_call (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS run_failure (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS run_fence (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
];

/**
 * Each table by the name it had before #76, and its name now. An object created before then holds
 * its Run under the former names, which the store renames when it opens (`openTables`).
 */
const formerNames = [
  ["interview_start", "run_start"],
  ["interview_lifecycle", "run_lifecycle"],
  ["interview_record", "run_record"],
  ["interview_call", "run_call"],
  ["interview_failure", "run_failure"],
  ["interview_fence", "run_fence"],
] as const;

/**
 * Opens the Run's tables in one synchronous transaction, so an object never holds half of each
 * layout. Each table the object holds under its former name, while it holds none under its name
 * now, is renamed in place: its rows stay as they were stored, never rewritten, and are read
 * through their codecs as any other (invariant 5). Then each table the object lacks is created,
 * empty.
 */
function openTables(storage: HostState["storage"]) {
  storage.transactionSync(() => {
    const held = new Set(
      storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map(({ name }) => name),
    );

    for (const [former, table] of formerNames)
      if (held.has(former) && !held.has(table))
        storage.sql.exec(`ALTER TABLE ${former} RENAME TO ${table}`);

    for (const statement of schema) storage.sql.exec(statement);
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

    openTables(storage);

    const rows = (table: string): readonly string[] =>
      storage.sql
        .exec(`SELECT row FROM ${table} ORDER BY ${table === "run_record" ? "seq" : "id"}`)
        .toArray()
        .map(({ row }) => storedText(row));

    const single = (table: string): string | null => rows(table)[0] ?? null;
    let tally: SaveTally = { saves: 0, bytes: 0, largest: 0 };

    /** Counts one write of these bytes and returns them. */
    const counted = (bytes: number) => {
      tally = {
        saves: tally.saves + 1,
        bytes: tally.bytes + bytes,
        largest: Math.max(tally.largest, bytes),
      };

      return bytes;
    };

    const put = (table: string, row: string) =>
      storage.sql.exec(`INSERT OR REPLACE INTO ${table} (id, row) VALUES (1, ?)`, row);

    /** One row written on its own, counted as one save. */
    const keep = (table: string, row: string) => {
      put(table, row);
      counted(row.length);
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
        const rowsWritten = [encodeStart(start), encodeLifecycle(stored.lifecycle)];
        const change = recordChange === null ? null : encodeRecordChange(recordChange);
        storage.transactionSync(() => {
          put("run_start", rowsWritten[0] ?? "");
          put("run_lifecycle", rowsWritten[1] ?? "");

          if (change !== null) storage.sql.exec("INSERT INTO run_record (row) VALUES (?)", change);
        });

        return counted(
          [...rowsWritten, change ?? ""].reduce((bytes, row) => bytes + row.length, 0),
        );
      },
      writePass(write) {
        const lifecycle = write.lifecycle === null ? null : encodeLifecycle(write.lifecycle);
        const change = write.recordChange === null ? null : encodeRecordChange(write.recordChange);
        storage.transactionSync(() => {
          if (lifecycle !== null) put("run_lifecycle", lifecycle);

          if (change !== null) storage.sql.exec("INSERT INTO run_record (row) VALUES (?)", change);
        });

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
        storage.sql.exec("INSERT OR IGNORE INTO run_fence (id, row) VALUES (1, ?)", row);
        counted(row.length);
      },
      fenced() {
        return single("run_fence") !== null;
      },
      saved: () => tally,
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
