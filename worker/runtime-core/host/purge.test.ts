/**
 * What an object keeps once its Run's delivery settled, and for how long, through a real host in
 * Node over an in-memory storage (`memoryState.testing.ts`): the marker that it settled
 * (`hostedRun.ts`), which no later life of the object tells of the Run past, and the purge of its
 * storage (`hostRun.ts`, `alarm.ts`), when it is scheduled, what holds it back and what is left
 * after it. OpenAI is the Realtime test driver at its edge, and the application a stand-in
 * at the delivery transport. Time is a `TestClock` the test moves itself, and the object's alarm
 * fires only when the test fires it. The purge over workerd's storage is `host.platform.test.ts`'s.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Logger, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import type { ProviderWebSocket } from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import { realtimeRecommendedSettings } from "../../providers/openaiRealtime/settings.ts";
import {
  realtimeTestDriver,
  type RealtimeDriverScript,
} from "../../providers/openaiRealtime/testing/testDriver.ts";
import { providerFailure, providerSuccess } from "../../runtime/providerOutcomes.ts";
import { AuthorizationFailure, type RuntimeDelivery } from "../../runtime/runtimeDelivery.ts";
import { createProviderLedInput } from "../../runtime/testing/providerLedSamples.ts";
import { storingDelivery } from "../../runtime/testing/storingDelivery.ts";
import { ApplicationRefused } from "../../shared/contracts/application.ts";
import {
  applicationDeliveryTarget,
  type HostedStartRequest,
} from "../../shared/contracts/runtimeDelivery.ts";
import { declareRuntime } from "./declaration.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { hostDiagnostics } from "./hostDiagnostics.ts";
import { hostLayer, localHostLayers, openHost, type HostLayers } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { HostDelivery, HostPlatform, HostRetention, type HostState } from "./services.ts";
import { RunStore } from "./store.ts";
import { capturedWorkersLogs } from "./telemetrySink.testing.ts";

const startedAt = Date.UTC(2040, 0, 1);

const runId = "run-purge";

const day = 24 * 60 * 60 * 1_000;

/** Production's TTL, which every host here has unless its test names another. */
const ttlMs = 7 * day;

const startBody: HostedStartRequest = {
  runId,
  profile: "realtime-v1",
  selection: {
    conversation: { id: "provider-led", version: 1 },
    execution: { id: "realtime", version: 1 },
  },
  connection: {
    exchangeId: `exchange-${runId}`,
    input: { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
  },
  // Instructions no model receives: OpenAI's call is a stand-in.
  execution: { agentInput: createProviderLedInput("<agent instructions>", "<finish>") },
  startupExpiresAt: startedAt + 30_000,
  deliveryTarget: applicationDeliveryTarget(runId),
  executionSettings: realtimeRecommendedSettings,
  language: "en",
};

const created = providerSuccess({
  status: 201,
  answerSdp: "answer-sdp",
  responseContentType: "application/sdp",
  sessionLocation: "https://provider.test/rtc_purge",
  sessionId: "rtc_purge",
  upstreamRequestId: "req_call",
});

const hangUp = async () => providerSuccess({ status: 204, upstreamRequestId: "req_hangup" });

/** OpenAI refusing a side connection for good. */
const sideRefused = async () =>
  providerFailure({
    stage: "session_setup",
    code: "sideband_connect_failed",
    providerStatus: 503,
    retryable: false,
  });

/** An OpenAI whose side connection is refused for good: the Run it started ends at once. */
const endsAtOnce: RealtimeDriverScript = {
  createCall: async () => created,
  connectSideband: sideRefused,
  hangUp,
};

type Options = Readonly<{
  script?: RealtimeDriverScript;
  delivery?: RuntimeDelivery;
  /** The host's Layers in place of production's. */
  layers?: HostLayers;
}>;

/** A host over `state`, as an object opens it when it wakes. */
const hostOver = (state: HostState, options: Options = {}) =>
  openHost(
    state,
    hostLayer(
      state,
      { OPENAI_API_KEY: Redacted.make("test-key") },
      declareRuntime({
        "provider-led": [
          hostedRealtimeOn({ driver: realtimeTestDriver(options.script ?? endsAtOnce) }),
        ],
      }),
      {
        diagnosticLog: capturedWorkersLogs().layer,
        ...options.layers,
        delivery: Layer.succeed(HostDelivery, options.delivery ?? storingDelivery()),
      },
    ),
  );

/** The diagnostic log in the object's own storage, where a purge finds it. */
const keepingLog: HostLayers = { diagnosticLog: RunDiagnosticLog.readable };

type Memory = ReturnType<typeof memoryHostState>;

/** The names of the tables the object holds, SQLite's own included, and its alarm. */
const heldBy = (state: Memory) => ({
  tables: state.storage.sql
    .exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .toArray()
    .map(({ name }) => name),
  alarm: state.alarm.at(),
});

const nothing = { tables: [], alarm: null };

/** When the Run's terminal delivery settled, as its object marked it: one time, or none. */
const settledAt = (state: Memory) =>
  heldBy(state).tables.includes("run_settled")
    ? state.storage.sql
        .exec("SELECT settled_at FROM run_settled")
        .toArray()
        .map(({ settled_at }) => settled_at)
    : [];

/** An application that records each result it is sent, and answers it as `answers` says. */
function receiving(answers: RuntimeDelivery["deliver"] = storingDelivery().deliver) {
  const results: unknown[] = [];
  const delivery: RuntimeDelivery = {
    ...storingDelivery(),
    deliver: (target, callback, delivered) => {
      if (callback === "completeRun") results.push(delivered);

      return answers(target, callback, delivered);
    },
  };

  return { results, delivery };
}

/** An application that refuses each delivery with this status. */
const refusing =
  (status: number): RuntimeDelivery["deliver"] =>
  () =>
    Effect.fail(new ApplicationRefused({ status }));

/** Gives the name of a table the object lacks to another's index, so that creating it fails. */
function refuseTable(state: Memory, table: string) {
  state.storage.sql.exec("CREATE TABLE other (value TEXT)");
  state.storage.sql.exec(`CREATE INDEX ${table} ON other (value)`);

  return () => state.storage.sql.exec(`DROP INDEX ${table}`);
}

/** Waits until none of the tasks the object retains still runs. */
const settled = (state: Memory) => Effect.promise(() => state.retained.settledTo(0));

/** An object whose Run started, ended at once and had its result delivered, all at `startedAt`. */
const afterRun = (options: Options = {}) =>
  Effect.gen(function* () {
    const state = memoryHostState();
    yield* TestClock.setTime(startedAt);
    const host = yield* hostOver(state, options);
    yield* host.methods.startRun(startBody);
    yield* settled(state);

    return { state, host };
  });

/** An object whose Run ended at `startedAt`, its result's delivery still to settle. */
const undelivered = () => afterRun({ delivery: receiving(refusing(503)).delivery });

/** Moves the clock to `at` and fires the object's alarm. */
const alarmAt = (state: Memory, host: Effect.Success<ReturnType<typeof hostOver>>, at: number) =>
  Effect.andThen(TestClock.setTime(at), state.alarm.fire(host.wake));

/** A point the code under test reaches, telling the test, and waits at until the test opens it. */
function gate() {
  let reach = () => {};
  let open = () => {};
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));

  return {
    reached,
    open,
    pass: () => {
      reach();

      return opened;
    },
  };
}

describe("HostRetention, the TTL a Runtime is configured with", () => {
  it.each([59_999, 31_536_000_001, 60_000.5, 0, -60_000, Number.NaN, Infinity])(
    "refuses %d at once",
    (ttl) => {
      expect(() => HostRetention.withTtl(ttl)).toThrow(RangeError);
    },
  );

  it.effect.each([
    { name: "a minute", retention: () => HostRetention.withTtl(60_000), ttl: 60_000 },
    { name: "365 days", retention: () => HostRetention.withTtl(365 * day), ttl: 365 * day },
    { name: "none", retention: () => HostRetention.withTtl(null), ttl: null },
    { name: "the default", retention: () => HostRetention.default, ttl: ttlMs },
    { name: "disabled", retention: () => HostRetention.disabled, ttl: null },
  ])("takes $name", ({ retention, ttl }) =>
    Effect.gen(function* () {
      const { purgeTtlMs } = yield* HostRetention.pipe(Effect.provide(retention()));

      expect(purgeTtlMs).toBe(ttl);
    }),
  );
});

describe("When an object's purge is scheduled", () => {
  it.effect("an object is purged its Runtime's TTL after its Run's result was delivered", () =>
    Effect.gen(function* () {
      const { state, host } = yield* afterRun({
        layers: { retention: HostRetention.withTtl(60_000) },
      });
      const scheduled = heldBy(state);
      yield* alarmAt(state, host, startedAt + 60_000);

      expect(scheduled.alarm).toBe(startedAt + 60_000);
      expect(scheduled.tables).toContain("run_purge");
      expect(heldBy(state)).toEqual(nothing);
    }),
  );

  it.effect(
    "the local Runtime keeps a Run, a fence and a refused Start for good, and sets no alarm for them",
    () =>
      Effect.gen(function* () {
        const layers = localHostLayers;
        const ran = yield* afterRun({ layers });

        const fenced = memoryHostState();
        const fencing = yield* hostOver(fenced, { layers });
        yield* fencing.methods.resolveStartAcceptance(runId);

        const refused = memoryHostState();
        const refusing = yield* hostOver(refused, {
          layers,
          delivery: {
            ...storingDelivery(),
            authorize: () =>
              Effect.fail(new AuthorizationFailure({ message: "runtime_delivery_unauthorized" })),
          },
        });
        yield* Effect.flip(refusing.methods.startRun(startBody));

        const kept = [ran.state, fenced, refused].map(heldBy);
        yield* TestClock.setTime(startedAt + 400 * day);

        for (const state of [ran.state, fenced, refused]) {
          const woken = yield* hostOver(state, { layers });
          yield* state.alarm.fire(woken.wake);
        }

        expect(kept.map(({ alarm }) => alarm)).toEqual([null, null, null]);
        // The Run's delivery is marked settled all the same.
        expect(settledAt(ran.state)).toEqual([startedAt]);
        expect(kept[1]?.tables).toEqual(["run_fence"]);
        expect(kept[2]?.tables).toEqual(["diagnostic_log"]);
        expect([ran.state, fenced, refused].map(heldBy)).toEqual(kept);
      }),
  );

  it.effect(
    "Realtime · while its result's delivery is retried a Run has no purge; one is scheduled once its time ran out",
    () =>
      Effect.gen(function* () {
        const { state, host } = yield* afterRun({
          delivery: {
            ...storingDelivery(),
            deliver: () => Effect.fail(new ApplicationRefused({ status: 503 })),
          },
        });

        const alarms = [];

        for (let attempt = 0; attempt < 4; attempt += 1) {
          const { tables, alarm } = heldBy(state);
          alarms.push({
            at: (alarm ?? 0) - startedAt,
            scheduled: tables.includes("run_purge"),
            settled: tables.includes("run_settled"),
          });
          yield* alarmAt(state, host, alarm ?? 0);
        }

        // The retries' own schedule: the next would fall 30 s after the result froze.
        expect(alarms).toEqual([
          { at: 2_000, scheduled: false, settled: false },
          { at: 6_000, scheduled: false, settled: false },
          { at: 14_000, scheduled: false, settled: false },
          { at: 22_000, scheduled: false, settled: false },
        ]);
        expect(settledAt(state)).toEqual([startedAt + 22_000]);
        expect(heldBy(state).alarm).toBe(startedAt + 22_000 + ttlMs);
      }),
  );

  it.effect(
    "Realtime · a Run that ends while its Start is in flight has its purge scheduled once that Start ends",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        const creating = gate();
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, {
          script: {
            createCall: async () => {
              await creating.pass();

              return created;
            },
            hangUp,
          },
        });
        const starting = yield* Effect.forkChild(Effect.flip(host.methods.startRun(startBody)), {
          startImmediately: true,
        });
        yield* Effect.promise(() => creating.reached);
        yield* host.methods.stopFailedStart(runId);
        // The call OpenAI has not answered for keeps the Ending to its cutoff.
        const cutoff = state.alarm.at() ?? 0;
        yield* alarmAt(state, host, cutoff);
        yield* settled(state);
        const inFlight = {
          phase: (yield* host.methods.readState(runId))?.phase,
          scheduled: heldBy(state).tables.includes("run_purge"),
          // Should the object be lost with its Start, the alarm still wakes it to look again.
          alarm: heldBy(state).alarm,
        };

        yield* TestClock.setTime(cutoff + 1_000);
        creating.open();
        yield* Fiber.join(starting);
        yield* settled(state);

        expect({ inFlight, alarm: heldBy(state).alarm }).toEqual({
          inFlight: { phase: "ended", scheduled: false, alarm: cutoff + 60_000 },
          alarm: cutoff + 1_000 + ttlMs,
        });
      }),
  );

  it.effect(
    "Realtime · a failed Run whose object was lost while it delivered its result wakes at the delivery's cutoff, when its delivery expires with nothing more sent, and is then scheduled",
    () =>
      Effect.gen(function* () {
        const { state } = yield* undelivered();
        state.storage.sql.exec("UPDATE run_lifecycle SET row = '{'");

        // The attempt never ends in this life of the object.
        const delivering = gate();
        yield* hostOver(state, {
          delivery: {
            ...storingDelivery(),
            deliver: () =>
              Effect.andThen(
                Effect.promise(() => delivering.pass()),
                Effect.die("the object was lost"),
              ),
          },
        });
        yield* Effect.promise(() => delivering.reached);
        const lost = heldBy(state);

        const cutoff = startedAt + 30_000;
        yield* TestClock.setTime(cutoff);
        const { results, delivery } = receiving();
        const woken = yield* hostOver(state, { delivery });
        yield* state.alarm.fire(woken.wake);

        expect({ alarm: lost.alarm, scheduled: lost.tables.includes("run_purge") }).toEqual({
          alarm: cutoff,
          scheduled: false,
        });
        expect(results).toEqual([]);
        expect(settledAt(state)).toEqual([cutoff]);
        expect(heldBy(state).alarm).toBe(cutoff + ttlMs);
      }),
  );

  it.effect(
    "tables an earlier version of Runtime left, with no Run it reads, are purged a TTL after the object wakes",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        state.storage.sql.exec("CREATE TABLE interview_start (id INTEGER PRIMARY KEY, row TEXT)");
        state.storage.sql.exec("INSERT INTO interview_start (row) VALUES ('<participant>')");
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state);
        const woken = { run: yield* host.methods.readState(runId), alarm: heldBy(state).alarm };
        yield* alarmAt(state, host, startedAt + ttlMs);

        expect(woken).toEqual({ run: null, alarm: startedAt + ttlMs });
        expect(heldBy(state)).toEqual(nothing);
      }),
  );

  it.effect(
    "a purge is never moved by the lives of the object that follow, which set its alarm again if it was lost",
    () =>
      Effect.gen(function* () {
        const { state } = yield* afterRun();
        const alarms = [heldBy(state).alarm];

        for (const later of [day, 2 * day, 6 * day]) {
          yield* TestClock.setTime(startedAt + later);
          yield* Effect.promise(() => state.storage.deleteAlarm());
          yield* hostOver(state);
          alarms.push(heldBy(state).alarm);
        }

        expect(new Set(alarms)).toEqual(new Set([startedAt + ttlMs]));
      }),
  );

  it.effect(
    "Realtime · a purge the storage refuses to schedule changes nothing of the Run's end, and is scheduled an hour later",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        // Another table's index holds the name the purge's table needs.
        state.storage.sql.exec("CREATE TABLE other (value TEXT)");
        state.storage.sql.exec("CREATE INDEX run_purge ON other (value)");
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state);
        yield* host.methods.startRun(startBody);
        yield* settled(state);
        const refused = {
          phase: (yield* host.methods.readState(runId))?.phase,
          alarm: heldBy(state).alarm,
        };

        state.storage.sql.exec("DROP INDEX run_purge");
        const hour = 60 * 60 * 1_000;
        yield* alarmAt(state, host, startedAt + hour);

        expect({ refused, alarm: heldBy(state).alarm }).toEqual({
          refused: { phase: "ended", alarm: startedAt + hour },
          alarm: startedAt + hour + ttlMs,
        });
      }).pipe(Effect.provide(Logger.layer([]))),
  );
});

describe("What an object keeps of a delivery that settled", () => {
  it.effect.each([
    { settled: "stored", status: null },
    { settled: "refused for good", status: 409 },
  ])(
    "Realtime · a result $settled is marked settled, and one lost since is not sent in its place",
    ({ status }) =>
      Effect.gen(function* () {
        const { state } = yield* afterRun(
          status === null ? {} : { delivery: receiving(refusing(status)).delivery },
        );
        const marked = settledAt(state);

        yield* TestClock.setTime(startedAt + 1_000);
        state.storage.sql.exec("UPDATE run_start SET row = '{'");
        const { results, delivery } = receiving();
        const woken = yield* hostOver(state, { delivery });
        yield* settled(state);

        expect(marked).toEqual([startedAt]);
        expect((yield* woken.methods.readState(runId))?.completion?.outcome).toBe("failed");
        expect(results).toEqual([]);
        // The purge its delivery scheduled stands.
        expect(heldBy(state).alarm).toBe(startedAt + ttlMs);
      }),
  );

  it.effect(
    "Realtime · a settling pass whose marker the storage refuses stores none of its write and resets the object, as any pass's write does; its next life sends the same result again at its retry, and settles then",
    () =>
      Effect.gen(function* () {
        const memory = memoryHostState();
        const aborted: unknown[] = [];
        const state = { ...memory, abort: (reason?: string) => void aborted.push(reason) };
        const allow = refuseTable(state, "run_settled");
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state);
        yield* host.methods.startRun(startBody);
        yield* settled(state);
        const stillRefused = yield* hostOver(state);
        const refused = {
          aborted: [...aborted],
          marked: settledAt(state),
          phase: (yield* stillRefused.methods.readState(runId))?.phase,
        };

        allow();
        const { results, delivery } = receiving();
        const woken = yield* hostOver(state, { delivery });
        yield* settled(state);
        // The delivery's retry, which the pass whose write was refused would have cleared.
        const { alarm: retryAt } = heldBy(state);
        const before = [...results];
        yield* alarmAt(state, woken, retryAt ?? startedAt);
        yield* settled(state);

        // A life of the object whose storage still refuses it answers for the Run all the same.
        expect(refused).toEqual({ aborted: ["run_write_failed"], marked: [], phase: "ended" });
        expect(aborted).toEqual(refused.aborted);
        expect(before).toEqual([]);
        expect(retryAt).toBeGreaterThan(startedAt);
        expect(retryAt).toBeLessThan(startedAt + 30_000);
        expect(results).toEqual([expect.objectContaining({ runId })]);
        expect(settledAt(state)).toEqual([retryAt]);
        expect(heldBy(state).alarm).toBe((retryAt ?? startedAt) + ttlMs);
      }).pipe(Effect.provide(Logger.layer([]))),
  );

  it.effect(
    "Realtime · a failed Run whose marker the storage refuses is still done; its next life sends the same result, and stores the marker then",
    () =>
      Effect.gen(function* () {
        const { state } = yield* undelivered();
        state.storage.sql.exec("UPDATE run_lifecycle SET row = '{'");
        const allow = refuseTable(state, "run_settled");
        const { results, delivery } = receiving();
        yield* hostOver(state, { delivery });
        yield* settled(state);
        const refused = { marked: settledAt(state), alarm: heldBy(state).alarm };

        allow();
        yield* TestClock.setTime(startedAt + 1_000);
        yield* hostOver(state, { delivery });
        yield* settled(state);

        expect(refused).toEqual({ marked: [], alarm: startedAt + ttlMs });
        expect(settledAt(state)).toEqual([startedAt + 1_000]);
        expect(results).toHaveLength(2);
        expect(results[1]).toEqual(results[0]);
      }).pipe(Effect.provide(Logger.layer([]))),
  );

  it.effect(
    "Realtime · a failed Run whose failure no longer decodes sends its result while its delivery has not settled, as after going back a release within its retries, and nothing once it has",
    () =>
      Effect.gen(function* () {
        const { state } = yield* undelivered();
        state.storage.sql.exec("UPDATE run_lifecycle SET row = '{'");
        yield* hostOver(state, { delivery: receiving(refusing(503)).delivery });
        yield* settled(state);
        const pending = settledAt(state);

        const { results, delivery } = receiving();

        for (const later of [1_000, 2_000]) {
          yield* TestClock.setTime(startedAt + later);
          state.storage.sql.exec("UPDATE run_failure SET row = '{'");
          yield* hostOver(state, { delivery });
          yield* settled(state);
        }

        expect(pending).toEqual([]);
        expect(results).toMatchObject([{ runId, endedAt: startedAt + 1_000 }]);
        expect(settledAt(state)).toEqual([startedAt + 1_000]);
      }),
  );
});

describe("What a purge leaves", () => {
  it.effect("a purge whose row does not decode is due the next time the object wakes", () =>
    Effect.gen(function* () {
      const { state } = yield* afterRun();
      state.storage.sql.exec("UPDATE run_purge SET purge_at = 'never'");
      yield* TestClock.setTime(startedAt + 1);
      const host = yield* hostOver(state);

      expect(yield* host.methods.readState(runId)).toBeNull();
      expect(heldBy(state)).toEqual(nothing);
    }),
  );

  it.effect(
    "Realtime · an object purged in memory takes a new Start, whose Run is recorded from its own beginning",
    () =>
      Effect.gen(function* () {
        const { state, host } = yield* afterRun({ layers: keepingLog });
        const rows = () =>
          state.storage.sql.exec("SELECT kind FROM diagnostic_log ORDER BY seq").toArray();
        const first = rows();
        yield* alarmAt(state, host, startedAt + ttlMs);
        yield* host.methods.startRun({
          ...startBody,
          startupExpiresAt: startedAt + ttlMs + 30_000,
        });
        yield* settled(state);
        yield* TestClock.adjust(2_000);

        expect((yield* host.methods.readState(runId))?.phase).toBe("ended");
        expect(rows()).toEqual(first);
        expect(heldBy(state).alarm).toBe(startedAt + 2 * ttlMs);
      }),
  );

  it.effect(
    "Realtime · neither a record waiting when the purge came nor a provider's late event writes anything after it",
    () =>
      Effect.gen(function* () {
        const listeners = new Map<string, (event: Readonly<{ data?: unknown }>) => void>();
        const listening = gate();
        const side: ProviderWebSocket = {
          readyState: 1,
          accept: () => undefined,
          close: () => undefined,
          send: () => undefined,
          addEventListener: (type, listener) => {
            listeners.set(type, listener);

            if (type === "error") void listening.pass();
          },
        };

        const { state, host } = yield* afterRun({
          layers: keepingLog,
          script: {
            createCall: async () => created,
            connectSideband: async () => providerSuccess(side),
            hangUp,
          },
        }).pipe(
          Effect.tap(() => Effect.promise(() => listening.reached)),
          Effect.tap(({ host: started }) => started.methods.stopFailedStart(runId)),
        );

        // OpenAI never closes the session, so the Run ends at Ending's cutoff.
        yield* alarmAt(state, host, state.alarm.at() ?? 0);
        const purgeAt = state.alarm.at() ?? 0;

        // Another exchange's refusal is recorded a second before the purge, with no write to carry it.
        yield* TestClock.setTime(purgeAt - 1_000);
        yield* Effect.flip(host.methods.continueConnection(runId, { exchangeId: "another" }));
        yield* alarmAt(state, host, purgeAt);
        const purged = heldBy(state);

        listeners.get("message")?.({ data: JSON.stringify({ type: "rate_limits.updated" }) });
        listeners.get("close")?.({});
        yield* TestClock.adjust(5_000);
        yield* settled(state);

        expect(purged).toEqual(nothing);
        expect(heldBy(state)).toEqual(nothing);
      }),
  );
});

/** A Run's summary, as the catalog declares it. */
const decodeSummary = Schema.decodeUnknownSync(hostDiagnostics["run.summary"]);

/** A call's identity, as OpenAI's driver reports it to `onCallIdentified`. */
const identityOf = (callId: string) => ({
  status: 201,
  responseContentType: "application/sdp",
  sessionLocation: `https://provider.test/${callId}`,
  sessionId: callId,
  upstreamRequestId: "req_call",
});

/** What the object's storage refuses while the test says so, and a deletion the test holds. */
type Refusals = { deletion: boolean; alarm: boolean; hold: (() => Promise<void>) | null };

/**
 * `memory` as an object's state whose storage refuses its deletion, or any alarm, while `refusals`
 * say so, and whose deletion first waits for the test when it holds it.
 */
function refusingWhen(memory: Memory, refusals: Refusals): Memory {
  return {
    ...memory,
    storage: {
      ...memory.storage,
      setAlarm: async (at) => {
        if (refusals.alarm) throw new Error("storage refused the alarm");
        await memory.storage.setAlarm(at);
      },
      deleteAll: async () => {
        await refusals.hold?.();

        if (refusals.deletion) throw new Error("storage refused the deletion");
        await memory.storage.deleteAll();
      },
    },
  };
}

/** The call the object's Run stores, as a store opened on it reads it: none without a Run. */
const storedCallOf = (state: Memory) =>
  Effect.map(
    RunStore.make().pipe(Effect.provideService(HostPlatform, { ctx: state, env: {} })),
    (store) => {
      const loaded = store.load();

      return loaded.kind === "run" ? (loaded.call?.callId ?? null) : null;
    },
  );

/** A refusal as the caller reads it: its status and code. */
const refusalOf = ({ status, error }: Readonly<{ status: number; error?: string }>) => ({
  status,
  error,
});

const purging = { status: 503, error: "runtime_controller_purging" };

/** When the object's purge is scheduled, as its storage holds it: one time, or none. */
const purgeRows = (state: Memory) =>
  heldBy(state).tables.includes("run_purge")
    ? state.storage.sql
        .exec("SELECT purge_at FROM run_purge")
        .toArray()
        .map(({ purge_at }) => purge_at)
    : [];

describe("A purge and the calls an object in memory takes meanwhile", () => {
  it.effect(
    "Realtime · a Start refused while the expired storage cannot be deleted is one error line of production's, and the object runs no write and asks for no alarm for it",
    () =>
      Effect.gen(function* () {
        const refusals: Refusals = { deletion: false, alarm: false, hold: null };
        const refusing = refusingWhen(memoryHostState(), refusals);
        /** The statements that write and the alarms asked for, counted as the object runs them. */
        const touched = { writes: 0, alarms: 0 };
        const state: Memory = {
          ...refusing,
          storage: {
            ...refusing.storage,
            sql: {
              exec: (query, ...bindings) => {
                if (!/^\s*SELECT\b/iu.test(query)) touched.writes += 1;

                return refusing.storage.sql.exec(query, ...bindings);
              },
            },
            setAlarm: async (at) => {
              touched.alarms += 1;
              await refusing.storage.setAlarm(at);
            },
          },
        };
        const { layer, lines } = capturedWorkersLogs();
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, { layers: { diagnosticLog: layer } });
        yield* host.methods.startRun(startBody);
        yield* settled(state);

        const purgeAt = startedAt + ttlMs;
        refusals.deletion = true;
        yield* alarmAt(state, host, purgeAt);
        yield* settled(state);
        const before = { held: heldBy(state), lines: lines.length, ...touched };

        yield* TestClock.setTime(purgeAt + 1_000);
        const later = { ...startBody, startupExpiresAt: purgeAt + 30_000 };
        const refused = refusalOf(yield* Effect.flip(host.methods.startRun(later)));
        yield* settled(state);

        expect({
          refused,
          held: heldBy(state),
          writes: touched.writes - before.writes,
          alarms: touched.alarms - before.alarms,
          lines: lines.slice(before.lines),
        }).toEqual({
          refused: purging,
          held: before.held,
          writes: 0,
          alarms: 0,
          lines: [
            {
              stream: "error",
              entry: {
                service: "voiceflare-runtime",
                runId,
                at: purgeAt + 1_000,
                kind: "runtime.start_failed",
                version: 3,
                payload: {
                  source: "runtime_controller",
                  runId,
                  operation: "connection",
                  exchangeId: later.connection.exchangeId,
                  error: "runtime_controller_purging",
                  status: 503,
                  failure: "refusal",
                  acceptance: "unresolved",
                  stage: "runtimeAccepted",
                },
              },
            },
          ],
        });
      }),
  );

  it.effect(
    "Realtime · a Start refused while the expired storage is being deleted reads and schedules nothing of it, and what the object stores once it is gone has a purge of its own",
    () =>
      Effect.gen(function* () {
        const memory = memoryHostState();
        const deleting = gate();
        const refusals: Refusals = { deletion: false, alarm: false, hold: null };
        const state = refusingWhen(memory, refusals);
        let authorizing = true;
        const delivery: RuntimeDelivery = {
          ...storingDelivery(),
          authorize: () =>
            authorizing
              ? Effect.void
              : Effect.fail(new AuthorizationFailure({ message: "runtime_delivery_unauthorized" })),
        };
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, { delivery, layers: keepingLog });
        yield* host.methods.startRun(startBody);
        yield* settled(state);

        const purgeAt = startedAt + ttlMs;
        refusals.hold = () => deleting.pass();
        yield* TestClock.setTime(purgeAt);
        const purge = yield* Effect.forkChild(state.alarm.fire(host.wake), {
          startImmediately: true,
        });
        yield* Effect.promise(() => deleting.reached);

        const later = { ...startBody, startupExpiresAt: purgeAt + 30_000 };
        const refused = [
          refusalOf(yield* Effect.flip(host.methods.startRun(later))),
          refusalOf(
            yield* Effect.flip(
              host.methods.continueConnection(runId, { exchangeId: later.connection.exchangeId }),
            ),
          ),
        ];
        const whileDeleting = heldBy(state).alarm;
        deleting.open();
        yield* Fiber.join(purge);
        const purged = heldBy(state);

        // A refused Start's record is all the object holds then, until its own purge.
        authorizing = false;
        yield* TestClock.setTime(purgeAt + 1_000);
        yield* Effect.flip(host.methods.startRun(later));
        const recorded = { ...heldBy(state), purgeAt: purgeRows(state) };

        // A fence stored after it holds for its own TTL.
        yield* TestClock.setTime(purgeAt + 2_000);
        const acceptance = yield* host.methods.resolveStartAcceptance(runId);

        expect({ refused, whileDeleting, purged }).toEqual({
          refused: [purging, purging],
          whileDeleting: null,
          purged: nothing,
        });
        expect(recorded).toEqual({
          tables: ["diagnostic_log", "run_purge"],
          alarm: purgeAt + 1_000 + ttlMs,
          purgeAt: [purgeAt + 1_000 + ttlMs],
        });
        expect({ acceptance, ...heldBy(state), purgeAt: purgeRows(state) }).toEqual({
          acceptance: "not_accepted",
          tables: ["diagnostic_log", "run_fence", "run_purge"],
          alarm: purgeAt + 2_000 + ttlMs,
          purgeAt: [purgeAt + 2_000 + ttlMs],
        });
      }),
  );

  it.effect.each([
    { life: "in memory when its alarm fires", woken: false },
    { life: "woken expired", woken: true },
  ])(
    "Realtime · while the storage of an object $life refuses its deletion and the alarm for the next attempt, each call asks for that alarm again, and one past the attempt's time deletes the storage itself",
    ({ woken }) =>
      Effect.gen(function* () {
        const memory = memoryHostState();
        const refusals: Refusals = { deletion: true, alarm: false, hold: null };
        const state = refusingWhen(memory, refusals);
        yield* TestClock.setTime(startedAt);
        const first = yield* hostOver(state);
        yield* first.methods.startRun(startBody);
        yield* settled(state);
        const kept = heldBy(state).tables;

        const purgeAt = startedAt + ttlMs;
        const hour = 60 * 60 * 1_000;
        refusals.alarm = true;
        yield* TestClock.setTime(purgeAt);
        // Its next life fails the deletion as it opens; the one in memory, as its alarm fires.
        const host = woken ? yield* hostOver(state) : first;

        if (!woken) yield* state.alarm.fire(host.wake);
        const wedged = heldBy(state).alarm;

        // A call while the platform still refuses any alarm is refused, and leaves none.
        yield* TestClock.setTime(purgeAt + 60_000);
        const stillRefused = refusalOf(yield* Effect.flip(host.methods.startRun(startBody)));
        const stillNone = heldBy(state).alarm;

        // Once the platform takes alarms again, the next call, a read of the state, asks for it.
        refusals.alarm = false;
        const read = yield* host.methods.readState(runId);
        const rearmed = heldBy(state);

        // That attempt fails too, and its own next attempt's alarm is refused as well.
        refusals.alarm = true;
        yield* alarmAt(state, host, purgeAt + hour);
        const wedgedAgain = heldBy(state).alarm;

        // Past that attempt's time, with nothing to wake it, a call deletes the storage first.
        refusals.deletion = false;
        refusals.alarm = false;
        const recoveredAt = purgeAt + 2 * hour;
        yield* TestClock.setTime(recoveredAt);
        const started = yield* host.methods.startRun({
          ...startBody,
          startupExpiresAt: recoveredAt + 30_000,
        });
        yield* settled(state);

        expect({ wedged, stillRefused, stillNone, read, rearmed, wedgedAgain }).toEqual({
          wedged: null,
          stillRefused: purging,
          stillNone: null,
          read: null,
          rearmed: { tables: kept, alarm: purgeAt + hour },
          wedgedAgain: null,
        });
        expect({ acceptance: started.acceptance, settled: settledAt(state) }).toEqual({
          acceptance: "accepted",
          settled: [recoveredAt],
        });
        expect(heldBy(state).alarm).toBe(recoveredAt + ttlMs);
      }).pipe(Effect.provide(Logger.layer([]))),
  );

  it.effect(
    "Realtime · a purge whose schedule the storage moved since the object read it deletes nothing, and the object still answers for its Run",
    () =>
      Effect.gen(function* () {
        const { state, host } = yield* afterRun();
        const movedTo = startedAt + 2 * ttlMs;
        state.storage.sql.exec("UPDATE run_purge SET purge_at = ?", movedTo);
        yield* alarmAt(state, host, startedAt + ttlMs);

        expect((yield* host.methods.readState(runId))?.phase).toBe("ended");
        expect({ alarm: heldBy(state).alarm, purgeAt: purgeRows(state) }).toEqual({
          alarm: movedTo,
          purgeAt: [movedTo],
        });
      }),
  );
});

describe("What an object purged in memory starts over with", () => {
  it.effect(
    "Realtime · a Run started on an object purged in memory counts its own saves, rows and alarm requests from zero",
    () =>
      Effect.gen(function* () {
        const log = capturedWorkersLogs();
        const { state, host } = yield* afterRun({ layers: { diagnosticLog: log.layer } });
        const purgeAt = startedAt + ttlMs;
        yield* alarmAt(state, host, purgeAt);
        yield* host.methods.startRun({ ...startBody, startupExpiresAt: purgeAt + 30_000 });
        yield* settled(state);

        const costs = log.lines.flatMap(({ entry }) => {
          if (entry.kind !== "run.summary") return [];
          const { saves, savedBytes, largestSave, sqlRowsWritten, alarmRequests } = decodeSummary(
            entry.payload,
          );

          return [{ saves, savedBytes, largestSave, sqlRowsWritten, alarmRequests }];
        });

        // Both Runs did the same: the second's counts are its own alone.
        expect(costs).toHaveLength(2);
        expect(costs[0]?.saves).toBeGreaterThan(0);
        expect(costs[0]?.sqlRowsWritten).toBeGreaterThan(0);
        expect(costs[0]?.alarmRequests).toBeGreaterThan(0);
        expect(costs[1]).toEqual(costs[0]);
      }),
  );

  it.effect(
    "an attempt put off past the purge is forgotten once the storage a failed deletion left behind is gone: the next purge falls at its own time",
    () =>
      Effect.gen(function* () {
        const memory = memoryHostState();
        const lost = { deletion: false };
        // The storage goes, and the deletion is reported as failed all the same.
        const state: Memory = {
          ...memory,
          storage: {
            ...memory.storage,
            deleteAll: async () => {
              await memory.storage.deleteAll();

              if (lost.deletion) throw new Error("storage reported the deletion as failed");
            },
          },
        };
        const minute = 60_000;
        const layers: HostLayers = { retention: HostRetention.withTtl(minute) };
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, { layers });
        yield* host.methods.startRun(startBody);
        yield* settled(state);

        lost.deletion = true;
        yield* alarmAt(state, host, startedAt + minute);
        const retried = heldBy(state);

        // The platform may fire early: the object then finds its storage gone.
        lost.deletion = false;
        const restartedAt = startedAt + 2 * minute;
        yield* alarmAt(state, host, restartedAt);
        yield* host.methods.startRun({ ...startBody, startupExpiresAt: restartedAt + 30_000 });
        yield* settled(state);

        expect(retried).toEqual({ tables: [], alarm: startedAt + minute + 60 * minute });
        expect(heldBy(state).alarm).toBe(restartedAt + minute);
      }).pipe(Effect.provide(Logger.layer([]))),
  );
});

describe("A fence stored on an object whose purge is already scheduled", () => {
  it.effect.each([
    { when: "due in a second", fenceAfter: ttlMs - 1_000 },
    { when: "already past due", fenceAfter: ttlMs + 1_000 },
  ])(
    "Realtime · puts the purge a refused Start's record scheduled, $when, off to its own whole TTL",
    ({ fenceAfter }) =>
      Effect.gen(function* () {
        const state = memoryHostState();
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, {
          layers: keepingLog,
          delivery: {
            ...storingDelivery(),
            authorize: () =>
              Effect.fail(new AuthorizationFailure({ message: "runtime_delivery_unauthorized" })),
          },
        });
        yield* Effect.flip(host.methods.startRun(startBody));
        const scheduled = purgeRows(state);

        const fencedAt = startedAt + fenceAfter;
        yield* TestClock.setTime(fencedAt);
        const acceptance = yield* host.methods.stopFailedStart(runId);
        const fenced = { ...heldBy(state), purgeAt: purgeRows(state) };

        // Its TTL less a second on, the fence still holds.
        yield* alarmAt(state, host, fencedAt + ttlMs - 1_000);
        const before = heldBy(state).tables;
        yield* alarmAt(state, host, fencedAt + ttlMs);

        expect({ scheduled, acceptance: acceptance.acceptance, fenced }).toEqual({
          scheduled: [startedAt + ttlMs],
          acceptance: "not_accepted",
          fenced: {
            tables: ["diagnostic_log", "run_fence", "run_purge"],
            alarm: fencedAt + ttlMs,
            purgeAt: [fencedAt + ttlMs],
          },
        });
        expect(before).toEqual(fenced.tables);
        expect(heldBy(state)).toEqual(nothing);
      }),
  );
});

describe("Realtime · a call OpenAI names once its creation stopped waiting", () => {
  it.effect.each([
    { after: "its object was purged", reused: false },
    { after: "another Run started on its purged object", reused: true },
  ])(
    "Realtime · named after its Start failed and $after, it is hung up and stored nowhere",
    ({ reused }) =>
      Effect.gen(function* () {
        const state = memoryHostState();
        let late: ((identity: ReturnType<typeof identityOf>) => unknown) | undefined;
        const hangups: Readonly<{ callId: string; runId: string | null }>[] = [];
        const script: RealtimeDriverScript = {
          createCall: async (input) => {
            // The first creation stops waiting before OpenAI names its call.
            if (late === undefined) {
              late = input.onCallIdentified;

              return providerFailure({
                stage: "call_creation",
                code: "provider_call_request_failed",
                retryable: true,
              });
            }
            await input.onCallIdentified?.(identityOf("rtc_purge"));

            return created;
          },
          connectSideband: sideRefused,
          hangUp: async (input) => {
            hangups.push({ callId: input.callId, runId: input.runId });

            return hangUp();
          },
        };
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, { script });
        const failed = refusalOf(yield* Effect.flip(host.methods.startRun(startBody)));
        yield* settled(state);

        const purgeAt = startedAt + ttlMs;
        yield* alarmAt(state, host, purgeAt);

        if (reused) {
          yield* host.methods.startRun({ ...startBody, startupExpiresAt: purgeAt + 30_000 });
          yield* settled(state);
        }
        const before = { ...heldBy(state), hangups: [...hangups] };

        yield* Effect.promise(async () => late?.(identityOf("rtc_late")));
        yield* settled(state);

        expect(failed).toEqual({ status: 502, error: "provider_call_failed" });
        expect({ ...heldBy(state), hangups }).toEqual({
          ...before,
          hangups: [...before.hangups, { callId: "rtc_late", runId }],
        });
        expect(yield* storedCallOf(state)).toBe(reused ? "rtc_purge" : null);
      }),
  );
});
