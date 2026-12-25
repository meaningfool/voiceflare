/**
 * The Run's storage, in the Durable Object's SQLite: one row for the accepted Start, one small
 * row for the Lifecycle (its phase, its timers and the execution handle), and each Record change
 * a pass filed appended as its own row, so the cost of a pass does not grow with the conversation
 *. A pass that changed stored state writes one transaction holding only what changed
 *. The Record is rebuilt after a restart by replaying its changes on an empty Record.
 *
 * `run_envelope` names the Run apart from all of it: one row, written with the Run's creation and
 * never again, whose version never moves. Whatever becomes of the other rows, it still says which
 * execution holds the Run's call and whom to tell of its end.
 *
 * `run_settled` holds that the Run's terminal result needs no further delivery, one unversioned
 * row whose presence says it all, so that every version of Runtime can tell it, whatever it can
 * still decode of the Run: a Run that settled is never told of again.
 *
 * Each table is created with the first row it holds, in the write's own transaction, so an object
 * that stored nothing holds none, whatever was read of it.
 *
 * `run_purge` holds when the object's whole storage is deleted (`alarm.ts`), one unversioned row:
 * every later version of Runtime must read it, even over a Run it can no longer decode. A row that
 * does not decode is due at once, so that no object keeps its storage for good. A fence, stored
 * with a schedule of its own, puts the row off to it and never brings it forward, so that the fence
 * holds for its whole TTL.
 *
 * The store counts what it saves for the Run: each transaction or statement that writes, the bytes
 * of the rows it holds, and the rows the storage says it wrote, which Cloudflare bills, so the Run's
 * summary can report its cost.
 *
 * Every row is read through its versioned codec (`storedState.ts`), which reads the rows of the
 * release before it too, and never writes what it read (`rollingCodec.ts`). A row that does not
 * decode is reported with its shape, the version it claims and the reason; nothing is repaired, and
 * the host ends that Run as `runtime_failed`. The envelope, the Start and the call each decode on
 * their own: a row that does not decode costs none of the others, so the Run's call is still hung up
 * and its delivery target still told of its end. Whether a call row is stored at all, decodable or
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
import { claimedVersion } from "./rollingCodec.ts";
import { HostPlatform, type HostState } from "./services.ts";
import {
  defaultStoredCodecs,
  encodeFence,
  envelopeOf,
  type StoredCall,
  type StoredCodecs,
  type StoredEnvelope,
  type StoredFailure,
  type StoredFence,
  type StoredKind,
  type StoredShapes,
  type StoredStart,
} from "./storedState.ts";

/** A stored row that does not decode: its shape, the version it claims and why. */
type Undecodable = Readonly<{ kind: StoredKind; version: string; reason: string }>;

/** What a read of stored rows came to: what they hold, or the first row that does not decode. */
type Read<Owned> =
  | Readonly<{ value: Owned; undecodable: null }>
  | Readonly<{ value: null; undecodable: Undecodable }>;

/** What an object that holds a Run says of it, whatever else of it decodes. */
type Kept = Readonly<{
  /** Whether a call row is stored, decodable or not: the Run got its provider call. */
  callStored: boolean;
  /** Whether the Run's terminal delivery settled: nothing more of it is told. */
  settled: boolean;
}>;

/** What a Durable Object finds in its storage when it wakes. */
export type Loaded =
  | Readonly<{ kind: "empty" }>
  | (Kept &
      Readonly<{
        kind: "run";
        envelope: StoredEnvelope;
        start: StoredStart;
        stored: Stored;
        /** The Record's changes, in the order they were filed, from which it was rebuilt. */
        changes: readonly RecordInput[];
        call: StoredCall | null;
      }>)
  | (Kept &
      Readonly<{
        kind: "undecodable";
        undecodable: Undecodable;
        envelope: StoredEnvelope | null;
        start: StoredStart | null;
        call: StoredCall | null;
      }>)
  | (Kept &
      Readonly<{
        kind: "failed";
        failure: StoredFailure;
        envelope: StoredEnvelope | null;
        start: StoredStart | null;
      }>);

/**
 * What names the Run an object holds: its envelope or, when that row does not decode, what its Start
 * says of the same; null when neither decodes.
 */
export const namedBy = (
  loaded: Readonly<{ envelope: StoredEnvelope | null; start: StoredStart | null }>,
): StoredEnvelope | null =>
  loaded.envelope ?? (loaded.start === null ? null : envelopeOf(loaded.start));

/**
 * What the store saved for the Run so far: its writes, their bytes and the largest, and the rows
 * every statement of its own wrote, a table's creation, the settled marker and a purge's schedule
 * included.
 */
type SaveTally = Readonly<{ saves: number; bytes: number; largest: number; rowsWritten: number }>;

/**
 * One pass's write: the Lifecycle when it changed, the Record change when it changed, and, for the
 * pass that settled the Run's delivery, when it did, whose marker the same transaction stores.
 */
type PassWrite = Readonly<{
  lifecycle: LifecycleState | null;
  recordChange: RecordInput | null;
  settledAt?: number;
}>;

export type RunStoreService = Readonly<{
  load(): Loaded;
  /**
   * The Run's creation, as one transaction: its envelope, the Start, the first Lifecycle and the
   * Record's first change. Throws when it fails, as on an object that already holds an envelope.
   */
  create(start: StoredStart, stored: Stored, recordChange: RecordInput | null): number;
  /**
   * One pass's write, as one transaction, the settled marker of a pass that settled the Run's
   * delivery included; returns the bytes written. Throws when it fails, and then stores none of it.
   */
  writePass(write: PassWrite): number;
  /** The Start with the reply its exchange answered, for a repeated exchange. */
  keepStart(start: StoredStart): void;
  keepCall(call: StoredCall): void;
  /** Ends a Run whose stored state no longer decodes, so it is never resumed. */
  keepFailure(failure: StoredFailure): void;
  /**
   * Stores that the Run's terminal delivery settled at `at`: delivered, refused for good or out of
   * time, where no pass's write does (`PassWrite.settledAt`), as for a failed Run. The first is
   * kept. Throws when the write fails.
   */
  markSettled(at: number): void;
  /**
   * Stores the acceptance fence: no later Start is accepted on this object. With `purgeAt`, the
   * object's purge is scheduled no earlier than it in the same transaction, a schedule already
   * stored put off to it, so that the fence holds for the whole TTL. Throws when the write fails.
   */
  keepFence(fence: StoredFence, purgeAt: number | null): void;
  /** Whether a fence is stored; its presence alone refuses a Start. */
  fenced(): boolean;
  /** What this object saved since it woke: each write, a transaction or a statement. */
  saved(): SaveTally;
  /** When the object's storage is to be deleted; null when no purge is scheduled. */
  purgeAt(): number | null;
  /**
   * Schedules the purge at `at`, unless one is: only a fence moves a schedule (`keepFence`).
   * Whether one is stored now: a write that fails is logged, never thrown.
   */
  trySchedulePurge(at: number): Effect.Effect<boolean>;
  /** Cancels the purge scheduled, as a Run's creation does in its own transaction. */
  clearPurge(): void;
  /** Whether the object holds any table, the store's or another's, SQLite's and workerd's aside. */
  hasUserTables(): boolean;
  /**
   * The object's storage was deleted behind the store: it forgets the tables and purge it knew,
   * and what it saved, so that the next Run's summary counts its own saves alone.
   */
  reset(): void;
}>;

/** The columns of a table that holds one stored row at most. */
const singleRow = "(id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)";

/** Each of the store's tables, as it is created. */
const schema = {
  run_envelope: `CREATE TABLE IF NOT EXISTS run_envelope ${singleRow}`,
  run_start: `CREATE TABLE IF NOT EXISTS run_start ${singleRow}`,
  run_lifecycle: `CREATE TABLE IF NOT EXISTS run_lifecycle ${singleRow}`,
  // Rows are only ever appended, so each takes the sequence after the last one's.
  run_record: "CREATE TABLE IF NOT EXISTS run_record (seq INTEGER PRIMARY KEY, row TEXT NOT NULL)",
  run_call: `CREATE TABLE IF NOT EXISTS run_call ${singleRow}`,
  run_failure: `CREATE TABLE IF NOT EXISTS run_failure ${singleRow}`,
  run_fence: `CREATE TABLE IF NOT EXISTS run_fence ${singleRow}`,
  run_settled:
    "CREATE TABLE IF NOT EXISTS run_settled (id INTEGER PRIMARY KEY CHECK (id = 1), settled_at INTEGER NOT NULL)",
  run_purge:
    "CREATE TABLE IF NOT EXISTS run_purge (id INTEGER PRIMARY KEY CHECK (id = 1), purge_at INTEGER NOT NULL)",
} as const;

type Table = keyof typeof schema;

/** The tables that hold the Run's rows, each a stored kind's text (`storedState.ts`). */
type RowTable = Exclude<Table, "run_settled" | "run_purge">;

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
  /** A store whose rows go through `codecs`, which every Runtime leaves to its own. */
  static readonly make = Effect.fnUntraced(function* (codecs: StoredCodecs = defaultStoredCodecs) {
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

    const settled = () =>
      tables().has("run_settled") &&
      storage.sql.exec("SELECT 1 FROM run_settled").toArray().length > 0;

    /** Stores the settled marker, unless one is: the first is kept. */
    const settle = (at: number) =>
      exec("INSERT OR IGNORE INTO run_settled (id, settled_at) VALUES (1, ?)", at);

    /** The purge is read again when next asked for, as the storage then holds it. */
    const clearPurge = () => {
      if (tables().has("run_purge")) exec("DELETE FROM run_purge");
      purge = undefined;
    };

    /** A row's content; one that is missing, or that its codec refuses, is undecodable. */
    function decoded<Kind extends StoredKind>(kind: Kind, row: string | null): StoredShapes[Kind] {
      if (row === null) throw new RowUndecodable({ kind, version: "unknown", reason: "missing" });

      try {
        return codecs[kind].decode(row);
      } catch {
        throw new RowUndecodable({
          kind,
          version: claimedVersion(row),
          reason: codecs[kind].refusalOf(row),
        });
      }
    }

    return RunStore.of({
      load() {
        const failureRow = single("run_failure");
        const envelopeRow = single("run_envelope");
        const startRow = single("run_start");

        if (envelopeRow === null && failureRow === null && startRow === null)
          return { kind: "empty" };
        const callRow = single("run_call");
        const kept = { callStored: callRow !== null, settled: settled() };
        // Each decodes on its own, so a row that does not decode costs none of the others.
        const envelope = read(() => decoded("envelope", envelopeRow));
        const start = read(() => decoded("start", startRow));
        const call = read(() => (callRow === null ? null : decoded("call", callRow)));

        const endedBy = (undecodable: Undecodable): Loaded => ({
          kind: "undecodable",
          undecodable,
          envelope: envelope.value,
          start: start.value,
          call: call.value,
          ...kept,
        });

        // A failure stored is the Run's end, whatever else of it decodes since.
        if (failureRow !== null) {
          const failure = read(() => decoded("failure", failureRow));

          return failure.undecodable === null
            ? {
                kind: "failed",
                failure: failure.value,
                envelope: envelope.value,
                start: start.value,
                ...kept,
              }
            : endedBy(failure.undecodable);
        }

        if (envelope.undecodable !== null) return endedBy(envelope.undecodable);

        if (start.undecodable !== null) return endedBy(start.undecodable);

        if (call.undecodable !== null) return endedBy(call.undecodable);

        const stored = read(() => ({
          lifecycle: decoded("lifecycle", single("run_lifecycle")),
          changes: rows("run_record").map((row) => decoded("record_change", row)),
        }));

        if (stored.undecodable !== null) return endedBy(stored.undecodable);
        const { lifecycle, changes } = stored.value;

        return {
          kind: "run",
          envelope: envelope.value,
          start: start.value,
          stored: { lifecycle, record: changes.reduce(recordStep, createRecord()) },
          changes,
          call: call.value,
          ...kept,
        };
      },
      create(start, stored, recordChange) {
        const envelopeRow = codecs.envelope.encode(envelopeOf(start));
        const startRow = codecs.start.encode(start);
        const lifecycleRow = codecs.lifecycle.encode(stored.lifecycle);
        const change = recordChange === null ? null : codecs.record_change.encode(recordChange);
        writing(
          [
            "run_envelope",
            "run_start",
            "run_lifecycle",
            ...(change === null ? [] : ["run_record" as const]),
          ],
          () => {
            // Inserted, never replaced: one envelope names the object's Run for good.
            exec("INSERT INTO run_envelope (id, row) VALUES (1, ?)", envelopeRow);
            put("run_start", startRow);
            put("run_lifecycle", lifecycleRow);

            if (change !== null) append(change);
            // The purge an earlier refused Start scheduled is not this Run's.
            clearPurge();
          },
        );

        return counted(
          envelopeRow.length + startRow.length + lifecycleRow.length + (change?.length ?? 0),
        );
      },
      writePass(write) {
        const lifecycle =
          write.lifecycle === null ? null : codecs.lifecycle.encode(write.lifecycle);
        const change =
          write.recordChange === null ? null : codecs.record_change.encode(write.recordChange);
        const { settledAt } = write;
        writing(
          [
            ...(lifecycle === null ? [] : ["run_lifecycle" as const]),
            ...(change === null ? [] : ["run_record" as const]),
            ...(settledAt === undefined ? [] : ["run_settled" as const]),
          ],
          () => {
            if (lifecycle !== null) put("run_lifecycle", lifecycle);

            if (change !== null) append(change);

            if (settledAt !== undefined) settle(settledAt);
          },
        );

        return counted((lifecycle?.length ?? 0) + (change?.length ?? 0));
      },
      keepStart(start) {
        keep("run_start", codecs.start.encode(start));
      },
      keepCall(call) {
        keep("run_call", codecs.call.encode(call));
      },
      keepFailure(failure) {
        keep("run_failure", codecs.failure.encode(failure));
      },
      markSettled(at) {
        writing(["run_settled"], () => settle(at));
      },
      keepFence(fence, purgeAt) {
        // The first fence stays: the first run id fenced is kept.
        const row = encodeFence(fence);
        writing(purgeAt === null ? ["run_fence"] : ["run_fence", "run_purge"], () => {
          exec("INSERT OR IGNORE INTO run_fence (id, row) VALUES (1, ?)", row);

          if (purgeAt === null) return;
          // Put off, never brought forward; a schedule that does not decode was due at once.
          const scheduled = storedPurgeAt(storage.sql);
          exec(
            "INSERT OR REPLACE INTO run_purge (id, purge_at) VALUES (1, ?)",
            Math.max(scheduled ?? purgeAt, purgeAt),
          );
        });

        if (purgeAt !== null) purge = undefined;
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
        tally = { saves: 0, bytes: 0, largest: 0, rowsWritten: 0 };
      },
    });
  });

  static readonly layer = Layer.effect(RunStore, RunStore.make());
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
