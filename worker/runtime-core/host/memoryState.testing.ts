/**
 * Test support: a Durable Object's state as the host reads it (`HostState`), in memory, for the
 * host's tests in Node: its SQLite storage over Node's, synchronous as workerd's is, with its
 * transactions and the deletion of all it holds, its one alarm, which a test reads and fires, and
 * the tasks the object was given to retain (`waitUntil`), which a test reads and waits on. The rows
 * a statement wrote are SQLite's own count of the rows it changed, which leaves out what workerd
 * counts besides, such as a table's creation: only a test on workerd reads the exact count. The host
 * never aborts the object in these tests: an abort throws.
 *
 * Piece: host (test support)
 * Implements: none
 */
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { Effect } from "effect";
import type { HostState } from "./services.ts";

/** A value of Node's SQLite as workerd's SQL storage gives it, a blob as an `ArrayBuffer`. */
function sqlValue(value: SQLOutputValue): SqlStorageValue {
  if (value instanceof Uint8Array) return value.slice().buffer;

  return typeof value === "bigint" ? Number(value) : value;
}

/** A SQL value as Node's SQLite takes it, a blob as bytes. */
function sqlInput(value: SqlStorageValue): SQLInputValue {
  return value instanceof ArrayBuffer ? new Uint8Array(value) : value;
}

/** The tasks an object was given to retain, as `waitUntil` received them. */
type RetainedTasks = Readonly<{
  /** How many of them have not settled yet. */
  running(): number;
  /**
   * Settles once at most `count` of them are still running, those retained meanwhile included:
   * woken as each settles, never on a timer.
   */
  settledTo(count: number): Promise<void>;
}>;

/** The object's one alarm, as the platform holds it. */
type PlatformAlarm = Readonly<{
  /** When it is set to fire, or null when none is set. */
  at(): number | null;
  /** Fires it, as the platform does: it is no longer set once `handler` starts. */
  fire<A, E>(handler: Effect.Effect<A, E>): Effect.Effect<A, E>;
}>;

/**
 * A Durable Object's state in memory, empty, as a new object finds it, with the tasks it retains
 * and its alarm.
 */
export function memoryHostState(): HostState &
  Readonly<{ retained: RetainedTasks; alarm: PlatformAlarm }> {
  const database = new DatabaseSync(":memory:");
  const changes = database.prepare("SELECT total_changes() AS changes");
  const rowsChanged = () => Number(changes.get()?.changes ?? 0);
  const running = new Set<Promise<unknown>>();
  const waiting = new Set<() => void>();
  let alarmAt: number | null = null;

  const retain = (task: Promise<unknown>) => {
    running.add(task);
    const settle = () => {
      running.delete(task);

      for (const check of waiting) check();
    };

    task.then(settle, settle);
  };

  const retained: RetainedTasks = {
    running: () => running.size,
    settledTo: (count) =>
      new Promise((resolve) => {
        const check = () => {
          if (running.size > count) return;
          waiting.delete(check);
          resolve();
        };

        waiting.add(check);
        check();
      }),
  };

  return {
    storage: {
      sql: {
        exec: (query, ...bindings) => {
          const before = rowsChanged();

          const rows = database
            .prepare(query)
            .all(...bindings.map(sqlInput))
            .map((row) =>
              Object.fromEntries(Object.entries(row).map(([key, value]) => [key, sqlValue(value)])),
            );

          return { toArray: () => rows, rowsWritten: rowsChanged() - before };
        },
      },
      transactionSync(body) {
        database.exec("BEGIN");

        try {
          const result = body();
          database.exec("COMMIT");

          return result;
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      },
      // workerd keeps whole milliseconds, and drops the rest.
      setAlarm: async (scheduledTime) => {
        alarmAt = Math.trunc(scheduledTime);
      },
      deleteAlarm: async () => {
        alarmAt = null;
      },
      // Every table goes, and the alarm with them, as on Runtime's compatibility date.
      deleteAll: async () => {
        const tables = database
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
          )
          .all();

        for (const { name } of tables) database.exec(`DROP TABLE "${String(name)}"`);
        alarmAt = null;
      },
    },
    waitUntil: retain,
    retained,
    alarm: {
      at: () => alarmAt,
      fire: (handler) =>
        Effect.suspend(() => {
          alarmAt = null;

          return handler;
        }),
    },
    abort: (reason) => {
      throw new Error(`The host aborted its object: ${String(reason)}`);
    },
  };
}
