import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { declareRuntime } from "./declaration.ts";
import { retentionMs } from "./diagnosticLog.ts";
import { hostLayer, openHost } from "./hostLayer.ts";
import { hostedRealtime } from "./realtimeHost.ts";

/** When the Start the log recorded was refused, by the test's clock. */
const refusedAt = 1_000;
const expiresAt = refusedAt + retentionMs;

/**
 * An object's storage after the Runtime before #1326 recorded a refused Start, with no Run: its
 * diagnostic log's rows and its retention row, in the tables and columns that code created, and the
 * alarm it set for the expiry.
 */
const storedByTheOldRuntime = [
  "CREATE TABLE diagnostic_log (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL)",
  `INSERT INTO diagnostic_log (at, kind, version, payload) VALUES (${String(refusedAt)}, 'runtime.start_failed', 2, '{"error":"invalid_conversation_input"}')`,
  "CREATE TABLE diagnostic_log_retention (id INTEGER PRIMARY KEY CHECK (id = 1), expires_at INTEGER, expired INTEGER NOT NULL)",
  `INSERT INTO diagnostic_log_retention (id, expires_at, expired) VALUES (1, ${String(expiresAt)}, 0)`,
];

/** A value of Node's SQLite as workerd's SQL storage gives it; the log's tables hold no blob. */
function sqlValue(value: SQLOutputValue): SqlStorageValue {
  if (value instanceof Uint8Array) throw new Error("The diagnostic log holds no blob");

  return typeof value === "bigint" ? Number(value) : value;
}

/**
 * A Durable Object's state in memory, as the host reads it: its SQLite storage, synchronous as
 * workerd's is, and its one alarm.
 */
function durableObjectState() {
  const database = new DatabaseSync(":memory:");
  let alarm: number | null = expiresAt;

  const storage = {
    sql: {
      exec: (query: string, ...bindings: SQLInputValue[]) => {
        const rows = database
          .prepare(query)
          .all(...bindings)
          .map((row) =>
            Object.fromEntries(Object.entries(row).map(([key, value]) => [key, sqlValue(value)])),
          );

        return { toArray: () => rows };
      },
    },
    transactionSync<Result>(body: () => Result): Result {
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
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };

  for (const statement of storedByTheOldRuntime) database.exec(statement);

  const tables = () =>
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'diagnostic%'")
      .all()
      .map(({ name }) => name);

  const retention = () =>
    database.prepare("SELECT expires_at, expired FROM diagnostic_log_retention").all();

  return {
    // A partial state in place of workerd's: the host reads only its SQL storage, transactions,
    // alarm and waitUntil (worker/interview/host/*.ts), each given here.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: every member the host reads is given above.
    ctx: { storage, waitUntil: (_task: Promise<unknown>): void => undefined } as DurableObjectState,
    alarm: () => alarm,
    tables,
    retention,
  };
}

/** Production's combinations, as worker/runtime.production.ts declares them. */
const production = declareRuntime({ "original-interview": [hostedRealtime] });

describe("D15 · a diagnostic log the Runtime before #1326 stored, under its Run controller", () => {
  it.effect(
    "D15 · the Run controller's alarm handler keeps the log until 30 days after the refusal, then drops it and remembers the expiry",
    () =>
      Effect.gen(function* () {
        const state = durableObjectState();
        yield* TestClock.setTime(expiresAt - 1);
        const host = yield* openHost(hostLayer(state.ctx, {}, production));

        // A wake before the expiry, such as the platform's retry, keeps the log and its alarm.
        yield* host.wake;
        expect(state.tables()).toEqual(["diagnostic_log", "diagnostic_log_retention"]);
        expect(state.alarm()).toBe(expiresAt);

        yield* TestClock.setTime(expiresAt);
        yield* host.wake;

        expect(state.tables()).toEqual(["diagnostic_log_retention"]);
        expect(state.retention()).toEqual([{ expires_at: expiresAt, expired: 1 }]);
        expect(state.alarm()).toBeNull();
      }),
  );
});
