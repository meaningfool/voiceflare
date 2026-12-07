/**
 * Test support: a Durable Object's state as the host reads it (`HostState`), in memory, for the
 * host's tests in Node: its SQLite storage over Node's, synchronous as workerd's is, with its
 * transactions, and an alarm no test fires. The host never aborts the object in these tests: an
 * abort throws.
 *
 * Piece: host (test support)
 * Implements: none
 */
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import type { HostState } from "./services.ts";

/** A value of Node's SQLite as workerd's SQL storage gives it; the host stores no blob here. */
function sqlValue(value: SQLOutputValue): SqlStorageValue {
  if (value instanceof Uint8Array) throw new Error("The host stores no blob");

  return typeof value === "bigint" ? Number(value) : value;
}

/** A SQL value as Node's SQLite takes it: the host binds no blob here. */
function sqlInput(value: SqlStorageValue): SQLInputValue {
  if (value instanceof ArrayBuffer) throw new Error("The host binds no blob");

  return value;
}

/** A Durable Object's state in memory, empty, as a new object finds it. */
export function memoryHostState(): HostState {
  const database = new DatabaseSync(":memory:");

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
    waitUntil: () => undefined,
    abort: (reason) => {
      throw new Error(`The host aborted its object: ${String(reason)}`);
    },
  };
}
