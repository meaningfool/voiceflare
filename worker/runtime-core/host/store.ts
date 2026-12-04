/**
 * The Run's storage, in the Durable Object's SQLite: one row for the accepted Start, one small
 * row for the Lifecycle (its phase, its timers and the execution handle), and each Record change
 * a pass filed appended as its own row, so the cost of a pass does not grow with the interview
 * (D13). A pass that changed stored state writes one transaction holding only what changed
 * (R2, D15). The Record is rebuilt after a restart by replaying its changes on an empty Record.
 *
 * The store counts what it saves for the Run: each transaction or statement that writes, and the
 * bytes of the rows it holds, so the Run's summary can compare its cost with package 7's (D13).
 *
 * Every row is read through its versioned codec (`storedState.ts`). A row that does not decode
 * is reported with its shape, the version it claims and the reason; nothing is repaired, and the
 * host ends that Run as `runtime_failed` (D14, D21).
 *
 * Piece: host
 * Implements: R2, R12, D13, D15, D30
 * I/O: the Durable Object's SQLite storage.
 * Plan: ../../../docs/plans/runtime-target-design.md#rules
 */
import { Context, Effect, Layer } from "effect";
import type { LifecycleState } from "../lifecycle/lifecycle.ts";
import { createRecord, recordStep, type RecordInput } from "../record/record.ts";
import type { Stored } from "../run/pass.ts";
import { HostPlatform } from "./services.ts";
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
    }>
  | Readonly<{ kind: "failed"; failure: StoredFailure; start: StoredStart | null }>;

/**
 * A Run package 7's runtime stored in this object before the switch-over, as its tables held it:
 * its run id, its phase and its provider session, when it named them.
 */
export type Package7Run = Readonly<{
  runId: string | null;
  phase: string | null;
  sessionId: string | null;
}>;

/** What the store saved for the Run so far: its writes, their bytes and the largest. */
export type SaveTally = Readonly<{ saves: number; bytes: number; largest: number }>;

/** One pass's write: the Lifecycle when it changed, the Record change when it changed. */
export type PassWrite = Readonly<{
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
  /** Stores package 7's acceptance fence: no later Start is accepted on this object. */
  keepFence(fence: StoredFence): void;
  /** Whether a fence is stored; its presence alone refuses a Start, as package 7's does. */
  fenced(): boolean;
  /**
   * Ends a Run package 7 stored here, never resuming it: drops package 7's tables in one
   * transaction and fences its run id, so no Start is accepted on this object again. Null when
   * package 7 stored nothing here.
   */
  retirePackage7(): Package7Run | null;
  /** What this object saved since it woke: each write, a transaction or a statement (D13). */
  saved(): SaveTally;
}>;

/** Package 7's tables (`worker/runtime/interviewFinalizationRepository.ts` until #1080). */
const package7Tables = [
  "runtime_controller_state",
  "runtime_controller_events",
  "runtime_provider_event_ids",
  "runtime_acceptance_fence",
] as const;

/**
 * Package 7's state row, whichever columns its version created. A Run stored before #982 names its
 * provider session `provider_call_id`: #983 renamed the Durable Object class instead of deleting
 * its state (#1164), so such a Run can still be in the object.
 */
type Package7Row = Readonly<Record<string, SqlStorageValue>>;

/** A text column of package 7's state row, or null when it is absent or holds no text. */
function package7Text(row: Package7Row | undefined, column: string): string | null {
  const value = row?.[column];

  return typeof value === "string" ? value : null;
}

const schema = [
  "CREATE TABLE IF NOT EXISTS interview_start (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS interview_lifecycle (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS interview_record (seq INTEGER PRIMARY KEY AUTOINCREMENT, row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS interview_call (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS interview_failure (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS interview_fence (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)",
];

type Row = Readonly<{ row: string }>;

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

    for (const statement of schema) storage.sql.exec(statement);

    const rows = (table: string): readonly string[] =>
      storage.sql
        .exec<Row>(
          `SELECT row FROM ${table} ORDER BY ${table === "interview_record" ? "seq" : "id"}`,
        )
        .toArray()
        .map(({ row }) => row);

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

    const optional = <Owned>(
      kind: StoredKind,
      table: string,
      decode: (raw: unknown) => Owned,
    ): Owned | null => {
      const row = single(table);

      return row === null ? null : decoded(kind, row, decode);
    };

    return RunStore.of({
      load() {
        const failureRow = single("interview_failure");
        const startRow = single("interview_start");

        if (failureRow === null && startRow === null) return { kind: "empty" };
        let start: StoredStart | null = null;
        let call: StoredCall | null = null;

        try {
          if (failureRow !== null) {
            const failure = decoded("failure", failureRow, decodeStoredFailure);
            const keptStart = startRow === null ? null : decodeOrNull(startRow, decodeStoredStart);

            return { kind: "failed", failure, start: keptStart };
          }

          start = startRow === null ? null : decoded("start", startRow, decodeStoredStart);
          call = optional("call", "interview_call", decodeStoredCall);
          const lifecycleRow = single("interview_lifecycle");

          if (start === null || lifecycleRow === null)
            throw new RowUndecodable({
              kind: start === null ? "start" : "lifecycle",
              version: "unknown",
              reason: "missing",
            });
          const lifecycle = decoded("lifecycle", lifecycleRow, decodeStoredLifecycle);

          const changes = rows("interview_record").map((row) =>
            decoded("record_change", row, decodeStoredRecordChange),
          );

          const record = changes.reduce(recordStep, createRecord());

          return { kind: "run", start, stored: { lifecycle, record }, changes, call };
        } catch (error) {
          if (!(error instanceof RowUndecodable)) throw error;

          return { kind: "undecodable", undecodable: error.undecodable, start, call };
        }
      },
      create(start, stored, recordChange) {
        const rowsWritten = [encodeStart(start), encodeLifecycle(stored.lifecycle)];
        const change = recordChange === null ? null : encodeRecordChange(recordChange);
        storage.transactionSync(() => {
          put("interview_start", rowsWritten[0] ?? "");
          put("interview_lifecycle", rowsWritten[1] ?? "");

          if (change !== null)
            storage.sql.exec("INSERT INTO interview_record (row) VALUES (?)", change);
        });

        return counted(
          [...rowsWritten, change ?? ""].reduce((bytes, row) => bytes + row.length, 0),
        );
      },
      writePass(write) {
        const lifecycle = write.lifecycle === null ? null : encodeLifecycle(write.lifecycle);
        const change = write.recordChange === null ? null : encodeRecordChange(write.recordChange);
        storage.transactionSync(() => {
          if (lifecycle !== null) put("interview_lifecycle", lifecycle);

          if (change !== null)
            storage.sql.exec("INSERT INTO interview_record (row) VALUES (?)", change);
        });

        return counted((lifecycle?.length ?? 0) + (change?.length ?? 0));
      },
      keepStart(start) {
        keep("interview_start", encodeStart(start));
      },
      keepCall(call) {
        keep("interview_call", encodeCall(call));
      },
      keepFailure(failure) {
        keep("interview_failure", encodeFailure(failure));
      },
      keepFence(fence) {
        // The first fence stays: package 7 keeps the first run id it fenced.
        const row = encodeFence(fence);
        storage.sql.exec("INSERT OR IGNORE INTO interview_fence (id, row) VALUES (1, ?)", row);
        counted(row.length);
      },
      fenced() {
        return single("interview_fence") !== null;
      },
      retirePackage7() {
        const present = new Set(
          storage.sql
            .exec<{ name: string }>(
              `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${package7Tables
                .map(() => "?")
                .join(", ")})`,
              ...package7Tables,
            )
            .toArray()
            .map(({ name }) => name),
        );

        if (present.size === 0) return null;

        const state = present.has("runtime_controller_state")
          ? storage.sql
              .exec<Package7Row>("SELECT * FROM runtime_controller_state LIMIT 1")
              .toArray()[0]
          : undefined;

        const fence = present.has("runtime_acceptance_fence")
          ? storage.sql
              .exec<{ run_id: string }>("SELECT run_id FROM runtime_acceptance_fence LIMIT 1")
              .toArray()[0]
          : undefined;

        const runId = package7Text(state, "run_id") ?? fence?.run_id ?? null;
        const row = runId === null ? null : encodeFence({ runId });
        storage.transactionSync(() => {
          for (const table of package7Tables) storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);

          if (row !== null)
            storage.sql.exec("INSERT OR IGNORE INTO interview_fence (id, row) VALUES (1, ?)", row);
        });
        counted(row?.length ?? 0);

        return {
          runId,
          phase: package7Text(state, "phase"),
          sessionId: package7Text(state, "session_id") ?? package7Text(state, "provider_call_id"),
        };
      },
      saved: () => tally,
    });
  });

  static readonly layer = Layer.effect(RunStore, RunStore.make);
}

function decodeOrNull<Owned>(row: string, decode: (raw: unknown) => Owned): Owned | null {
  try {
    return decode(row);
  } catch {
    return null;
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
