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
import { Effect, Fiber, Layer, Logger, Redacted } from "effect";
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
import { hostLayer, localHostLayers, openHost, type HostLayers } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { HostDelivery, HostRetention, type HostState } from "./services.ts";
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

/** An OpenAI whose side connection is refused for good: the Run it started ends at once. */
const endsAtOnce: RealtimeDriverScript = {
  createCall: async () => created,
  connectSideband: async () =>
    providerFailure({
      stage: "session_setup",
      code: "sideband_connect_failed",
      providerStatus: 503,
      retryable: false,
    }),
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
