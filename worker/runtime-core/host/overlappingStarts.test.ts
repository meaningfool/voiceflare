/**
 * Two Starts of one Run that overlap while the application confirms the first: whichever is
 * refused, the object keeps the Run the other creates, and the Starts create one call between
 * them. Each test opens a real host in Node over an in-memory storage (`memoryState.testing.ts`),
 * with OpenAI's call the Realtime test driver at its edge and an application whose confirmation of
 * each Start waits until the test lets it answer. A Start in flight also puts off a purge of the
 * object's storage (`hostRun.ts`). Time is a `TestClock` the test moves itself.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import type { ProviderWebSocket } from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import { realtimeTestDriver } from "../../providers/openaiRealtime/testing/testDriver.ts";
import { realtimeRecommendedSettings } from "../../providers/openaiRealtime/settings.ts";
import { providerSuccess } from "../../runtime/providerOutcomes.ts";
import { AuthorizationFailure, type RuntimeDelivery } from "../../runtime/runtimeDelivery.ts";
import { createProviderLedInput } from "../../runtime/testing/providerLedSamples.ts";
import { storedAnswer } from "../../runtime/testing/storingDelivery.ts";
import {
  applicationDeliveryTarget,
  type HostedStartRequest,
} from "../../shared/contracts/runtimeDelivery.ts";
import { declareRuntime } from "./declaration.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { hostLayer, openHost, type HostLayers } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { HostDelivery } from "./services.ts";
import { capturedWorkersLogs } from "./telemetrySink.testing.ts";

/** The host's clock at the Starts. */
const startedAt = Date.UTC(2040, 0, 1);

const runId = "run-overlap";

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
  execution: {
    agentInput: createProviderLedInput("<agent instructions>", "<finish>"),
  },
  startupExpiresAt: startedAt + 30_000,
  deliveryTarget: applicationDeliveryTarget(runId),
  executionSettings: realtimeRecommendedSettings,
  language: "en",
};

/** How the application answers one Start's confirmation, once the test lets it. */
type Confirmation = "confirmed" | "refused";

/**
 * The application's confirmation of one Start, which waits until the test answers it: `reached`
 * settles when the Start asks for it.
 */
function confirmation() {
  let reach = () => {};
  let answer = (_answer: Confirmation) => {};
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const answered = new Promise<Confirmation>((resolve) => (answer = resolve));

  return {
    reached,
    answer,
    /** Waits for the test's answer, telling it the Start asked. */
    ask: () => {
      reach();

      return answered;
    },
  };
}

/**
 * The application: each Start's confirmation, in the order the Starts ask, is the next of
 * `confirmations`; it refuses one as unauthorized. It stores every delivery.
 */
function application(confirmations: ReturnType<typeof confirmation>[]): RuntimeDelivery {
  let asked = 0;

  return {
    authorize: () =>
      Effect.suspend(() => {
        const next = confirmations[asked];
        asked += 1;

        if (next === undefined) return Effect.die("a Start the test did not expect");

        return Effect.flatMap(
          Effect.promise(() => next.ask()),
          (answer) =>
            answer === "confirmed"
              ? Effect.void
              : Effect.fail(new AuthorizationFailure({ message: "runtime_delivery_unauthorized" })),
        );
      }),
    deliver: (_target, callback, delivery) => Effect.sync(() => storedAnswer(callback, delivery)),
  };
}

/**
 * OpenAI's side connection, which opens at once and takes in what Runtime sends. `listening`
 * settles once Runtime has attached its listeners, the error listener last.
 */
function sideConnection() {
  let listened = () => {};
  const listening = new Promise<void>((resolve) => (listened = resolve));

  const socket: ProviderWebSocket = {
    readyState: 1,
    accept: () => undefined,
    close: () => undefined,
    send: () => undefined,
    addEventListener: (type) => {
      if (type === "error") listened();
    },
  };

  return { socket, listening };
}

/**
 * A host whose application confirms each Start as `confirmations` answer it, and the calls OpenAI
 * created on it. It hosts production's diagnostic log unless a test gives another.
 */
const hostWith = (confirmations: ReturnType<typeof confirmation>[], layers: HostLayers = {}) =>
  Effect.gen(function* () {
    const state = memoryHostState();
    const side = sideConnection();
    const calls: string[] = [];

    const driver = realtimeTestDriver({
      createCall: async () => {
        const sessionId = `rtc_${String(calls.length + 1)}`;
        calls.push(sessionId);

        return providerSuccess({
          status: 201,
          answerSdp: "answer-sdp",
          responseContentType: "application/sdp",
          sessionLocation: `https://provider.test/${sessionId}`,
          sessionId,
          upstreamRequestId: "req_call",
        });
      },
      connectSideband: async () => providerSuccess(side.socket),
      hangUp: async () => providerSuccess({ status: 204, upstreamRequestId: "req_hangup" }),
    });

    yield* TestClock.setTime(startedAt);

    const host = yield* openHost(
      state,
      hostLayer(
        state,
        { OPENAI_API_KEY: Redacted.make("test-key") },
        declareRuntime({ "provider-led": [hostedRealtimeOn({ driver })] }),
        {
          diagnosticLog: capturedWorkersLogs().layer,
          ...layers,
          delivery: Layer.succeed(HostDelivery, application(confirmations)),
        },
      ),
    );

    return { host, state, calls, listening: Effect.promise(() => side.listening) };
  });

/** A Start on `host`, running until it is answered, by its outcome: the run id or the refusal. */
const startOn = (host: Effect.Success<ReturnType<typeof hostWith>>["host"], start = startBody) =>
  Effect.forkChild(
    host.methods.startRun(start).pipe(
      Effect.map(({ runId: started }) => ({ started })),
      Effect.catch(({ status, error }) => Effect.succeed({ refused: { status, error } })),
    ),
    { startImmediately: true },
  );

describe("Realtime · two Starts of one Run that overlap", () => {
  it.effect(
    "Realtime · a Start refused while another is being confirmed leaves the Run that other creates reachable by Stop, its state and its alarm",
    () =>
      Effect.gen(function* () {
        const first = confirmation();
        const second = confirmation();
        const { host, state, calls, listening } = yield* hostWith([first, second]);

        // Both Starts wait for their confirmation: the second passed its own check while the
        // first was being confirmed.
        const firstStart = yield* startOn(host);
        yield* Effect.promise(() => first.reached);
        const secondStart = yield* startOn(host);
        yield* Effect.promise(() => second.reached);

        first.answer("refused");
        const refused = yield* Fiber.join(firstStart);
        second.answer("confirmed");
        const started = yield* Fiber.join(secondStart);

        const starting = (yield* host.methods.readState(runId))?.phase ?? null;

        // The participant's audio is ready: the Run goes live, and a Stop then ends it.
        yield* listening;
        yield* host.methods.reportMediaReady(runId);

        const stopped = yield* host.methods
          .stopRun(runId, { endReason: "participant_stopped", source: "browser_request" })
          .pipe(
            Effect.catch(({ status, error }) => Effect.succeed({ refused: { status, error } })),
          );
        const ending = (yield* host.methods.readState(runId))?.phase ?? null;

        // OpenAI never closes the session, so the Ending runs to its own deadline, which only the
        // Run's alarm reaches.
        const alarm = state.alarm.at();
        if (alarm !== null) yield* TestClock.setTime(alarm);
        yield* state.alarm.fire(host.wake);
        const ended = yield* host.methods.readState(runId);

        expect({ refused, started, calls, starting, stopped, ending }).toMatchObject({
          refused: { refused: { status: 403, error: "runtime_delivery_unauthorized" } },
          started: { started: runId },
          calls: ["rtc_1"],
          starting: "starting",
          stopped: { accepted: true },
          ending: "ending",
        });
        expect({ phase: ended?.phase, endReason: ended?.completion?.endReason }).toEqual({
          phase: "ended",
          endReason: "participant_stopped",
        });
      }),
  );

  it.effect("Realtime · two overlapping Starts that are both confirmed create one call", () =>
    Effect.gen(function* () {
      const first = confirmation();
      const second = confirmation();
      const { host, calls } = yield* hostWith([first, second]);

      const firstStart = yield* startOn(host);
      yield* Effect.promise(() => first.reached);
      const secondStart = yield* startOn(host);
      yield* Effect.promise(() => second.reached);

      first.answer("confirmed");
      second.answer("confirmed");
      const outcomes = [yield* Fiber.join(firstStart), yield* Fiber.join(secondStart)];

      expect({
        started: outcomes.filter((outcome) => "started" in outcome).length,
        calls,
      }).toEqual({ started: outcomes.length, calls: ["rtc_1"] });
    }),
  );

  it.effect(
    "Realtime · a Start that arrives after an overlapping one was refused, while another is still being confirmed, creates no second call",
    () =>
      Effect.gen(function* () {
        const first = confirmation();
        const second = confirmation();
        const third = confirmation();
        const { host, calls } = yield* hostWith([first, second, third]);

        const firstStart = yield* startOn(host);
        yield* Effect.promise(() => first.reached);
        const secondStart = yield* startOn(host);
        yield* Effect.promise(() => second.reached);

        first.answer("refused");
        yield* Fiber.join(firstStart);

        // The second Start is still being confirmed when the third arrives.
        const thirdStart = yield* startOn(host);
        yield* Effect.promise(() => third.reached);
        second.answer("confirmed");
        third.answer("confirmed");
        yield* Fiber.join(secondStart);
        yield* Fiber.join(thirdStart);

        expect({
          calls,
          state: (yield* host.methods.readState(runId))?.phase,
        }).toEqual({
          calls: ["rtc_1"],
          state: "starting",
        });
      }),
  );
});

/** Production's purge TTL. */
const ttlMs = 7 * 24 * 60 * 60 * 1_000;

/** The names of the tables an object holds. */
const tablesOf = (state: ReturnType<typeof memoryHostState>) =>
  state.storage.sql
    .exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .toArray()
    .map(({ name }) => name);

/** When the object's purge is scheduled, as its storage holds it. */
const purgeAtOf = (state: ReturnType<typeof memoryHostState>) =>
  state.storage.sql.exec("SELECT purge_at FROM run_purge").toArray()[0]?.purge_at;

/**
 * An object an earlier Start was refused on, whose purge falls due, and whose alarm fires, while a
 * second Start waits for its confirmation. The object keeps its log in its storage: production's,
 * which keeps nothing, would leave a refused Start's object empty, with no purge to fall due.
 */
const purgeDueMidStart = Effect.gen(function* () {
  const first = confirmation();
  const second = confirmation();
  const { host, state, calls, listening } = yield* hostWith([first, second], {
    diagnosticLog: RunDiagnosticLog.readable,
  });
  const refused = yield* startOn(host);
  yield* Effect.promise(() => first.reached);
  first.answer("refused");
  yield* Fiber.join(refused);
  const scheduledAt = state.alarm.at();

  const dueAt = startedAt + ttlMs;
  yield* TestClock.setTime(dueAt);
  const starting = yield* startOn(host, { ...startBody, startupExpiresAt: dueAt + 30_000 });
  yield* Effect.promise(() => second.reached);
  yield* state.alarm.fire(host.wake);

  return { host, state, calls, listening, second, starting, scheduledAt, dueAt };
});

describe("Realtime · a Start in flight when the object's purge falls due", () => {
  it.effect(
    "Realtime · the purge an earlier refused Start scheduled is put off, and cancelled once the Start is accepted",
    () =>
      Effect.gen(function* () {
        const { host, state, calls, listening, second, starting, scheduledAt, dueAt } =
          yield* purgeDueMidStart;
        const putOff = { alarm: state.alarm.at(), tables: tablesOf(state) };

        second.answer("confirmed");
        const started = yield* Fiber.join(starting);

        expect({ scheduledAt, putOff }).toEqual({
          scheduledAt: dueAt,
          putOff: { alarm: dueAt + 60_000, tables: ["diagnostic_log", "run_purge"] },
        });
        expect({ started, calls }).toEqual({ started: { started: runId }, calls: ["rtc_1"] });
        // The alarm is the Run's own: once connected, its audio is awaited for 15 s.
        yield* listening;
        expect(state.alarm.at()).toBe(dueAt + 15_000);

        // Past the time the purge was put off to, the Run it was not for is still there.
        yield* TestClock.setTime(dueAt + 60_000);
        yield* state.alarm.fire(host.wake);
        expect(yield* host.methods.readState(runId)).not.toBeNull();
        expect(state.storage.sql.exec("SELECT * FROM run_purge").toArray()).toEqual([]);
      }),
  );

  it.effect(
    "Realtime · a fence stored meanwhile stays, refuses the Start and puts the purge due off to its own TTL",
    () =>
      Effect.gen(function* () {
        const { host, state, calls, second, starting, dueAt } = yield* purgeDueMidStart;
        const acceptance = yield* host.methods.resolveStartAcceptance(runId);

        // The alarm may fire again while the Start is still in flight.
        yield* state.alarm.fire(host.wake);
        second.answer("confirmed");
        const refused = yield* Fiber.join(starting);

        expect({ acceptance, refused, calls, tables: tablesOf(state) }).toEqual({
          acceptance: "not_accepted",
          refused: { refused: { status: 409, error: "runtime_start_not_accepted" } },
          calls: [],
          tables: ["diagnostic_log", "run_fence", "run_purge"],
        });
        expect({ purgeAt: purgeAtOf(state), alarm: state.alarm.at() }).toEqual({
          purgeAt: dueAt + ttlMs,
          alarm: dueAt + ttlMs,
        });

        // Once the minute the purge was put off by has passed, the fence is still there.
        yield* TestClock.setTime(dueAt + 60_000);
        yield* state.alarm.fire(host.wake);
        expect({ tables: tablesOf(state), alarm: state.alarm.at() }).toEqual({
          tables: ["diagnostic_log", "run_fence", "run_purge"],
          alarm: dueAt + ttlMs,
        });

        yield* TestClock.setTime(dueAt + ttlMs);
        yield* state.alarm.fire(host.wake);
        expect({ tables: tablesOf(state), alarm: state.alarm.at() }).toEqual({
          tables: [],
          alarm: null,
        });
      }),
  );
});

describe("Realtime · an object lost with a Start in flight", () => {
  it.effect(
    "Realtime · a fence stored while the Start waits for its confirmation is stored with its purge, which an object lost then keeps",
    () =>
      Effect.gen(function* () {
        const waiting = confirmation();
        const { host, state } = yield* hostWith([waiting]);
        yield* startOn(host);
        yield* Effect.promise(() => waiting.reached);
        yield* host.methods.stopFailedStart(runId);
        const lost = { tables: tablesOf(state), alarm: state.alarm.at() };

        // Its next life knows no Start, the first one's never ended, and keeps the fence's purge,
        // though its alarm fires early.
        yield* TestClock.setTime(startedAt + 60_000);
        const woken = yield* openHost(
          state,
          hostLayer(state, {}, declareRuntime({ "provider-led": [hostedRealtimeOn()] }), {
            diagnosticLog: capturedWorkersLogs().layer,
          }),
        );
        yield* state.alarm.fire(woken.wake);

        expect({ lost, alarm: state.alarm.at() }).toEqual({
          lost: { tables: ["run_fence", "run_purge"], alarm: startedAt + ttlMs },
          alarm: startedAt + ttlMs,
        });
      }),
  );
});
