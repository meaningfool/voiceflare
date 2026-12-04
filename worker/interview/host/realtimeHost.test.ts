/**
 * Realtime's side connection under the host's own clock: the platform calls the connection's
 * listeners outside any Effect, and what they record must still be stamped by the clock the host
 * runs with, here a `TestClock` far from the platform's. The host runs in Node over an in-memory
 * SQLite storage; OpenAI's call and side connection are stand-ins, and so is the application's
 * delivery.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import type {
  ProviderSocketEvent,
  ProviderWebSocket,
} from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import { realtimeTestDriver } from "../../providers/openaiRealtime/testing/testDriver.ts";
import { providerSuccess } from "../../runtime/providerOutcomes.ts";
import { createInterviewConversationInput } from "../../runtime/testing/interviewConversationPreset.ts";
import { declareRuntime } from "./declaration.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { hostLayer, openHost } from "./hostLayer.ts";
import { hostedRealtime } from "./realtimeHost.ts";
import type { RuntimeStartRequest } from "../../shared/contracts/runtimeStart.ts";
import { HostDelivery } from "./services.ts";
import { storingDelivery } from "../../runtime/testing/storingDelivery.ts";

/** The host's clock at the Start: decades from the platform's, so the two never agree. */
const startedAt = Date.UTC(2040, 0, 1);

const runId = "run-side-clock";

/** A value of Node's SQLite as workerd's SQL storage gives it; the host stores no blob here. */
function sqlValue(value: SQLOutputValue): SqlStorageValue {
  if (value instanceof Uint8Array) throw new Error("The host stores no blob");

  return typeof value === "bigint" ? Number(value) : value;
}

/** A Durable Object's state in memory: its SQLite storage, synchronous as workerd's is, and alarm. */
function durableObjectState(): DurableObjectState {
  const database = new DatabaseSync(":memory:");
  let alarm: number | null = null;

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

  // A partial state in place of workerd's: the host reads only its SQL storage, transactions,
  // alarm and waitUntil (worker/interview/host/*.ts), each given here.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: every member the host reads is given above.
  return { storage, waitUntil: (_task: Promise<unknown>): void => undefined } as DurableObjectState;
}

/**
 * OpenAI's side connection, opened only when the test releases it. `listening` settles once
 * Runtime has attached its listeners, after which it takes in the call as connected in the same
 * turn; `emit` raises an event on Runtime's end, as the platform does.
 */
function sideConnection() {
  const listeners = new Map<string, ((event: ProviderSocketEvent) => void)[]>();
  let release = () => {};
  let listened = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const listening = new Promise<void>((resolve) => (listened = resolve));

  const socket: ProviderWebSocket = {
    readyState: 1,
    accept: () => undefined,
    close: () => undefined,
    send: () => undefined,
    addEventListener: (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);

      // The error listener is the last one Runtime attaches.
      if (type === "error") listened();
    },
  };

  return {
    connect: () => released.then(() => providerSuccess(socket)),
    release,
    listening,
    emit: (type: "message" | "error", event: ProviderSocketEvent) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
}

const startBody: RuntimeStartRequest = {
  runId,
  profile: "realtime-v1",
  selection: {
    conversation: { id: "original-interview", version: 1 },
    execution: { id: "realtime", version: 1 },
  },
  connection: { exchangeId: `exchange-${runId}`, input: { sdp: "v=0\r\n" } },
  // Instructions no model receives: this test never reaches a provider.
  execution: {
    agentInput: createInterviewConversationInput("<interview instructions>", "<finish>"),
  },
  startupExpiresAt: startedAt + 30_000,
  deliveryTarget: { integration: "lab", context: { runId } },
};

describe("R12 · Realtime's side connection, under the host's clock", () => {
  it.effect(
    "R12 · the call's connection, an OpenAI event and an error event on the side connection are recorded at the host's time",
    () =>
      Effect.gen(function* () {
        const side = sideConnection();

        const driver = realtimeTestDriver({
          createCall: async () =>
            providerSuccess({
              status: 201,
              answerSdp: "answer-sdp",
              responseContentType: "application/sdp",
              sessionLocation: "https://provider.test/rtc_side_clock",
              sessionId: "rtc_side_clock",
              upstreamRequestId: "req_call",
            }),
          connectSideband: side.connect,
        });

        // The application accepts the Run and stores whatever it is given.
        const delivery = Layer.succeed(HostDelivery, storingDelivery());

        const layer = hostLayer(
          durableObjectState(),
          { OPENAI_API_KEY: "test-key" },
          declareRuntime({ "original-interview": [hostedRealtime] }),
          { driver, delivery, diagnosticLog: RunDiagnosticLog.readable },
        );

        yield* TestClock.setTime(startedAt);
        const host = yield* openHost(layer);

        const started = yield* host.methods.startRun(startBody);

        expect(started.runId).toBe(runId);

        yield* TestClock.setTime(startedAt + 1_000);
        side.release();
        yield* Effect.promise(() => side.listening);

        yield* TestClock.setTime(startedAt + 1_005);
        side.emit("message", {
          data: JSON.stringify({ type: "session.updated", event_id: "evt_1", session: {} }),
        });

        yield* TestClock.setTime(startedAt + 1_010);
        side.emit("error", {});

        const page = yield* host.methods.readDiagnostics(runId, null);

        const fromSide = page.records.flatMap(({ at, kind, payload }) =>
          kind === "realtime.provider_event_observed" ||
          kind === "runtime.live_degraded" ||
          (kind === "runtime.startup" && payload.includes('"sessionConnected"'))
            ? [{ kind, at }]
            : [],
        );

        expect(fromSide).toEqual([
          { kind: "runtime.startup", at: startedAt + 1_000 },
          { kind: "realtime.provider_event_observed", at: startedAt + 1_005 },
          { kind: "runtime.live_degraded", at: startedAt + 1_010 },
        ]);
      }),
  );
});
