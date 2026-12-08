/**
 * Test support: a Durable Object's state as the host reads it (`HostState`), in memory, for the
 * host's tests in Node: its SQLite storage over Node's, synchronous as workerd's is, with its
 * transactions, an alarm no test fires, and the tasks the object was given to retain
 * (`waitUntil`), which a test reads and waits on. The host never aborts the object in these tests:
 * an abort throws.
 *
 * Piece: host (test support)
 * Implements: none
 */
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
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

/**
 * A Durable Object's state in memory, empty, as a new object finds it, with the tasks it retains.
 */
export function memoryHostState(): HostState & Readonly<{ retained: RetainedTasks }> {
  const database = new DatabaseSync(":memory:");
  const running = new Set<Promise<unknown>>();
  const waiting = new Set<() => void>();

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
          const rows = database
            .prepare(query)
            .all(...bindings.map(sqlInput))
            .map((row) =>
              Object.fromEntries(Object.entries(row).map(([key, value]) => [key, sqlValue(value)])),
            );

          return { toArray: () => rows };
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
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
    waitUntil: retain,
    retained,
    abort: (reason) => {
      throw new Error(`The host aborted its object: ${String(reason)}`);
    },
  };
}
