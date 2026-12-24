/**
 * The host's background work (`background.ts`) through a real host in Node, over an in-memory
 * storage that keeps the tasks the object was given to retain (`memoryState.testing.ts`). OpenAI
 * is the Realtime test driver at its edge, and the application a stand-in at the delivery
 * transport; each holds its answer until the test lets it go, so the test reads what the object
 * retains, and what the alarm waits for, while that work is still in flight. The object's alarm
 * (`alarm.ts`) is the platform's at its edge: gone once it fires, unless the host sets it again.
 * Time is a `TestClock` the test never moves unless it says so.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import type { ProviderWebSocket } from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import {
  openAiDriverOver,
  realtimeTestDriver,
  type RealtimeDriverScript,
} from "../../providers/openaiRealtime/testing/testDriver.ts";
import type { ApplicationCallback } from "../../runtime/applicationCallbacks.ts";
import { providerFailure, providerSuccess } from "../../runtime/providerOutcomes.ts";
import type { RuntimeDelivery } from "../../runtime/runtimeDelivery.ts";
import { realtimeRecommendedSettings } from "../../providers/openaiRealtime/settings.ts";
import { createProviderLedInput } from "../../runtime/testing/providerLedSamples.ts";
import { storedAnswer } from "../../runtime/testing/storingDelivery.ts";
import {
  applicationDeliveryTarget,
  type HostedStartRequest,
} from "../../shared/contracts/runtimeDelivery.ts";
import { RunAlarm } from "./alarm.ts";
import { HostBackground } from "./background.ts";
import { declareRuntime } from "./declaration.ts";
import { hostLayer, openHost } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { HostDelivery, HostPlatform, type HostState } from "./services.ts";
import { RunStore } from "./store.ts";
import { capturedWorkersLogs } from "./telemetrySink.testing.ts";

/** The host's clock at the Start. */
const startedAt = Date.UTC(2040, 0, 1);

const runId = "run-background";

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

/** The call OpenAI creates for the Start. */
const call = {
  status: 201,
  responseContentType: "application/sdp",
  sessionLocation: "https://provider.test/rtc_background",
  sessionId: "rtc_background",
  upstreamRequestId: "req_call",
};

const created = providerSuccess({ ...call, answerSdp: "answer-sdp" });

const hungUp = providerSuccess({ status: 204, upstreamRequestId: "req_hangup" });

/**
 * A point the code under test reaches and waits at until the test opens it: `reached` settles
 * when it arrives there.
 */
function gate() {
  let reach = () => {};
  let open = () => {};
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));

  return {
    reached,
    open,
    /** Waits at the gate, telling the test it arrived. */
    pass: () => {
      reach();

      return opened;
    },
  };
}

/**
 * OpenAI's side connection, open at once, which takes in what Runtime sends. `listening` settles
 * once Runtime has attached its listeners, the error listener last, after which it takes in the
 * call as connected in the same turn.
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
 * The application, which stores every delivery once `hold` lets it through; `order` hears each
 * terminal result it stored.
 */
function application(
  order: string[],
  hold: (callback: ApplicationCallback) => Promise<void> = async () => undefined,
): RuntimeDelivery {
  return {
    authorize: () => Effect.void,
    deliver: (_target, callback, delivery) =>
      Effect.andThen(
        Effect.promise(() => hold(callback)),
        Effect.sync(() => {
          if (callback === "completeRun") order.push("result stored");

          return storedAnswer(callback, delivery);
        }),
      ),
  };
}

/** The host of one object over `state`, with OpenAI as `script` plays it. */
const hostOver = (state: HostState, script: RealtimeDriverScript, delivery: RuntimeDelivery) =>
  openHost(
    state,
    hostLayer(
      state,
      { OPENAI_API_KEY: Redacted.make("test-key") },
      declareRuntime({
        "provider-led": [hostedRealtimeOn({ driver: realtimeTestDriver(script) })],
      }),
      {
        delivery: Layer.succeed(HostDelivery, delivery),
        diagnosticLog: capturedWorkersLogs().layer,
      },
    ),
  );

/** Waits until at most `count` of the object's retained tasks still run. */
const settledTo = (state: ReturnType<typeof memoryHostState>, count: number) =>
  Effect.promise(() => state.retained.settledTo(count));

describe("Realtime · the host's background work is retained by its object", () => {
  it.effect(
    "Realtime · a hang-up, and the result's delivery it leads to, each run in a task the object retains until it settles",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        const order: string[] = [];
        const hangUp = gate();
        const delivery = gate();

        const host = yield* hostOver(
          state,
          {
            createCall: async () => created,
            // The side connection is refused for good: the Run ends, and its call is hung up.
            connectSideband: async () =>
              providerFailure({
                stage: "session_setup",
                code: "sideband_connect_failed",
                providerStatus: 503,
                retryable: false,
              }),
            hangUp: async (input) => {
              order.push(`hang-up ${input.callId}`);
              await hangUp.pass();
              order.push("hung up");

              return hungUp;
            },
          },
          application(order, (callback) =>
            callback === "completeRun" ? delivery.pass() : Promise.resolve(),
          ),
        );

        yield* TestClock.setTime(startedAt);
        yield* host.methods.startRun(startBody);
        yield* Effect.promise(() => hangUp.reached);
        yield* settledTo(state, 1);
        const whileHangingUp = { running: state.retained.running(), order: [...order] };

        hangUp.open();
        yield* Effect.promise(() => delivery.reached);
        yield* settledTo(state, 1);
        const whileDelivering = { running: state.retained.running(), order: [...order] };

        delivery.open();
        yield* settledTo(state, 0);

        expect({ whileHangingUp, whileDelivering, order }).toEqual({
          whileHangingUp: { running: 1, order: ["hang-up rtc_background"] },
          whileDelivering: { running: 1, order: ["hang-up rtc_background", "hung up"] },
          order: ["hang-up rtc_background", "hung up", "result stored"],
        });
      }),
  );

  it.effect(
    "Realtime · a restart's release of a call stored before its handle runs in a task the object retains until it settles",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        const order: string[] = [];
        const identified = gate();
        const hangUp = gate();
        yield* TestClock.setTime(startedAt);

        // OpenAI names the call, and the Start goes no further before the object restarts.
        const first = yield* hostOver(
          state,
          {
            createCall: async (input) => {
              await input.onCallIdentified?.(call);
              await identified.pass();

              return created;
            },
          },
          application(order),
        );

        yield* Effect.forkDetach(first.methods.startRun(startBody));
        yield* Effect.promise(() => identified.reached);

        yield* hostOver(
          state,
          {
            hangUp: async (input) => {
              order.push(`hang-up ${input.callId}`);
              await hangUp.pass();
              order.push("hung up");

              return hungUp;
            },
          },
          application([]),
        );
        yield* Effect.promise(() => hangUp.reached);
        yield* settledTo(state, 1);
        const whileReleasing = state.retained.running();

        hangUp.open();
        yield* settledTo(state, 0);

        expect({ whileReleasing, order }).toEqual({
          whileReleasing: 1,
          order: ["hang-up rtc_background", "hung up"],
        });
      }),
  );

  it.effect(
    "Realtime · the side connection's opening runs in a task the object retains, with each attempt's native request; the Run's end stops it, and no attempt follows",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        const attempted = gate();
        const signals: (AbortSignal | null | undefined)[] = [];

        // OpenAI never answers an attempt, and gives it up once its request is aborted.
        const transport = (_url: string | URL | Request, init?: RequestInit) => {
          const signal = init?.signal;
          signals.push(signal);
          void attempted.pass();

          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        };

        const host = yield* hostOver(
          state,
          {
            createCall: async () => created,
            connectSideband: (input) => openAiDriverOver(transport).connectSideband(input),
            hangUp: async () => hungUp,
          },
          application([]),
        );

        yield* TestClock.setTime(startedAt);
        yield* host.methods.startRun(startBody);
        yield* Effect.promise(() => attempted.reached);
        yield* settledTo(state, 2);
        const whileOpening = state.retained.running();

        // The application's required stop ends the Run while its side connection is opening.
        yield* host.methods.stopFailedStart(runId);
        yield* settledTo(state, 0);
        const aborted = signals.map((signal) => signal?.aborted);

        // Past the opening's every pause and its deadline, no other attempt goes out.
        yield* TestClock.adjust(60_000);
        yield* settledTo(state, 0);

        expect({ whileOpening, aborted, attempts: signals.length }).toEqual({
          whileOpening: 2,
          aborted: [true],
          attempts: 1,
        });
      }),
  );

  it.effect(
    "Realtime · a connection error, then a 503, on the side connection's first attempts do not end the Run, which goes live once an attempt opens it",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        const side = sideConnection();
        const upgrade = new Response(null);
        Object.defineProperty(upgrade, "webSocket", { value: side.socket });

        const answers = [
          () => Promise.reject(new TypeError("Network connection lost.")),
          () => Promise.resolve(new Response("unavailable", { status: 503 })),
          () => Promise.resolve(upgrade),
        ];

        let attempted = 0;

        const transport = () => {
          const answer = answers[attempted];
          attempted += 1;

          return answer?.() ?? Promise.reject(new Error("unexpected attempt"));
        };

        const host = yield* hostOver(
          state,
          {
            createCall: async () => created,
            connectSideband: (input) => openAiDriverOver(transport).connectSideband(input),
            hangUp: async () => hungUp,
          },
          application([]),
        );

        yield* TestClock.setTime(startedAt);
        yield* host.methods.startRun(startBody);

        // Each answer settles on the platform's time, then the pause it leads to passes.
        for (let pause = 0; pause < 3; pause += 1) {
          yield* TestClock.withLive(Effect.sleep(1));
          yield* TestClock.adjust(2_000);
        }

        const opening = (yield* host.methods.readState(runId))?.phase;
        yield* host.methods.reportMediaReady(runId).pipe(Effect.ignore);
        const ready = (yield* host.methods.readState(runId))?.phase;

        expect({ attempted, opening, ready }).toEqual({
          attempted: 3,
          opening: "starting",
          ready: "live",
        });
      }),
  );

  it.effect(
    "a request to the object's alarm runs in a task the object retains, and the alarm returns only once the platform answered it",
    () =>
      Effect.gen(function* () {
        const memory = memoryHostState();
        const order: string[] = [];
        const answered = gate();

        // The platform answers the alarm's request only when the test lets it.
        const state: HostState = {
          ...memory,
          storage: {
            ...memory.storage,
            deleteAlarm: async () => {
              await answered.pass();
              order.push("alarm cleared");
            },
          },
        };

        const host = yield* hostOver(state, {}, application(order));

        // With no Run here, the alarm clears itself.
        const waking = yield* Effect.forkChild(
          Effect.andThen(
            host.wake,
            Effect.sync(() => order.push("alarm returned")),
          ),
          { startImmediately: true },
        );

        yield* Effect.promise(() => answered.reached);
        yield* settledTo(memory, 1);
        const whileRequesting = memory.retained.running();

        answered.open();
        yield* Fiber.join(waking);

        expect({ whileRequesting, order }).toEqual({
          whileRequesting: 1,
          order: ["alarm cleared", "alarm returned"],
        });
      }),
  );
});

describe("Realtime · the alarm after a restart", () => {
  it.effect(
    "Realtime · an alarm that wakes a restarted object returns only once the restart's hang-up and the result's delivery it led to have settled",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        const order: string[] = [];
        const hangUp = gate();
        const side = sideConnection();
        yield* TestClock.setTime(startedAt);

        const first = yield* hostOver(
          state,
          {
            createCall: async () => created,
            connectSideband: async () => providerSuccess(side.socket),
          },
          application([]),
        );

        yield* first.methods.startRun(startBody);
        yield* Effect.promise(() => side.listening);
        yield* first.methods.reportMediaReady(runId);
        const live = (yield* first.methods.readState(runId))?.phase;

        // The object restarts while live: the restart hangs the call up and ends the Run.
        const restarted = yield* hostOver(
          state,
          {
            hangUp: async (input) => {
              order.push(`hang-up ${input.callId}`);
              await hangUp.pass();
              order.push("hung up");

              return hungUp;
            },
          },
          application(order),
        );

        const waking = yield* Effect.forkChild(
          Effect.andThen(
            restarted.wake,
            Effect.sync(() => order.push("alarm returned")),
          ),
          { startImmediately: true },
        );

        yield* Effect.promise(() => hangUp.reached);
        hangUp.open();
        yield* Fiber.join(waking);

        expect({ live, order }).toEqual({
          live: "live",
          order: ["hang-up rtc_background", "hung up", "result stored", "alarm returned"],
        });
      }),
  );
});

describe("Realtime · an alarm that fires before the time it was set for", () => {
  it.effect(
    "Realtime · an alarm 1 ms early is set again for the same deadline, and an abandoned Run ends at it",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        const side = sideConnection();
        yield* TestClock.setTime(startedAt);

        const host = yield* hostOver(
          state,
          {
            createCall: async () => created,
            connectSideband: async () => providerSuccess(side.socket),
            hangUp: async () => hungUp,
          },
          application([]),
        );

        yield* host.methods.startRun(startBody);
        yield* Effect.promise(() => side.listening);

        // The participant's page went away before its audio was ready: only the alarm reaches the
        // object from here on.
        const deadline = startedAt + 15_000;
        const set = state.alarm.at();

        yield* TestClock.setTime(deadline - 1);
        yield* state.alarm.fire(host.wake);
        const early = { alarm: state.alarm.at(), run: yield* host.methods.readState(runId) };

        yield* TestClock.setTime(deadline);
        yield* state.alarm.fire(host.wake);
        const onTime = yield* host.methods.readState(runId);

        // OpenAI never closes the session, so Ending runs to its own deadline, 10 s on.
        yield* TestClock.setTime(deadline + 10_000);
        yield* state.alarm.fire(host.wake);
        const ended = yield* host.methods.readState(runId);

        expect({
          set,
          early: { alarm: early.alarm, phase: early.run?.phase },
          onTime: onTime?.phase,
          ended: { phase: ended?.phase, endReason: ended?.completion?.endReason },
        }).toEqual({
          set: deadline,
          early: { alarm: deadline, phase: "starting" },
          onTime: "ending",
          ended: { phase: "ended", endReason: "runtime_failed" },
        });
      }),
  );

  it.effect(
    "Realtime · a failed Run, which has no pass left to run, sets an early alarm again for its storage's purge, 7 days after its result was delivered",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        const side = sideConnection();
        const order: string[] = [];
        yield* TestClock.setTime(startedAt);

        const first = yield* hostOver(
          state,
          {
            createCall: async () => created,
            connectSideband: async () => providerSuccess(side.socket),
          },
          application([]),
        );

        yield* first.methods.startRun(startBody);
        yield* Effect.promise(() => side.listening);

        // The object restarts on a Lifecycle that no longer decodes: the Run fails, and its
        // result is delivered.
        state.storage.sql.exec("UPDATE run_lifecycle SET row = '{'");
        const failed = yield* hostOver(state, { hangUp: async () => hungUp }, application(order));
        yield* settledTo(state, 0);

        const purge = startedAt + 7 * 24 * 60 * 60 * 1_000;
        const set = state.alarm.at();

        yield* TestClock.setTime(purge - 1);
        yield* state.alarm.fire(failed.wake);
        const early = {
          alarm: state.alarm.at(),
          phase: (yield* failed.methods.readState(runId))?.phase,
        };

        yield* TestClock.setTime(purge);
        yield* state.alarm.fire(failed.wake);
        const after = { alarm: state.alarm.at(), run: yield* failed.methods.readState(runId) };

        expect({ order, set, early, after }).toEqual({
          order: ["result stored"],
          set: purge,
          early: { alarm: purge, phase: "ended" },
          after: { alarm: null, run: null },
        });
      }),
  );

  it.effect("a deadline between two milliseconds sets the alarm at the later one", () =>
    Effect.gen(function* () {
      const state = memoryHostState();
      const alarm = yield* RunAlarm.pipe(
        Effect.provide(
          RunAlarm.layer.pipe(
            Layer.provide(Layer.mergeAll(HostBackground.layer, RunStore.layer)),
            Layer.provide(Layer.succeed(HostPlatform, { ctx: state, env: {} })),
          ),
        ),
      );

      yield* alarm.arm(startedAt + 0.25);

      expect(state.alarm.at()).toBe(startedAt + 1);
    }),
  );
});

describe("Realtime · a Run that ends while OpenAI creates its call", () => {
  it.effect.each([
    { when: "before OpenAI names the call", identifiedFirst: false },
    { when: "after OpenAI names the call", identifiedFirst: true },
  ])(
    "Realtime · a required stop $when hangs that call up once, opens no side connection, and the Start fails with no answer kept",
    ({ identifiedFirst }) =>
      Effect.gen(function* () {
        const state = memoryHostState();
        const creating = gate();
        /** Each hang-up's call, and the Run whose safety identifier it carries. */
        const hangups: Readonly<{ callId: string; runId: string | null }>[] = [];
        let sideAttempts = 0;

        const host = yield* hostOver(
          state,
          {
            createCall: async (input) => {
              if (identifiedFirst) await input.onCallIdentified?.(call);
              await creating.pass();

              if (!identifiedFirst) await input.onCallIdentified?.(call);

              return created;
            },
            connectSideband: async () => {
              sideAttempts += 1;

              return providerSuccess(sideConnection().socket);
            },
            hangUp: async (input) => {
              hangups.push({ callId: input.callId, runId: input.runId });

              return hungUp;
            },
          },
          application([]),
        );

        yield* TestClock.setTime(startedAt);

        const starting = yield* Effect.forkChild(Effect.flip(host.methods.startRun(startBody)), {
          startImmediately: true,
        });

        yield* Effect.promise(() => creating.reached);
        const stopped = yield* host.methods.stopFailedStart(runId);
        creating.open();
        const refused = yield* Fiber.join(starting);
        yield* settledTo(state, 0);

        const repeated = yield* Effect.flip(
          host.methods.continueConnection(runId, { exchangeId: startBody.connection.exchangeId }),
        );

        expect({
          stopped: stopped.acceptance,
          refused: { status: refused.status, error: refused.error, acceptance: refused.acceptance },
          repeated: { status: repeated.status, acceptance: repeated.acceptance },
          hangups,
          sideAttempts,
          phase: (yield* host.methods.readState(runId))?.phase,
        }).toEqual({
          stopped: "accepted",
          refused: {
            status: 409,
            error: "runtime_controller_start_failed",
            acceptance: "accepted",
          },
          repeated: { status: 409, acceptance: "accepted" },
          hangups: [{ callId: "rtc_background", runId }],
          sideAttempts: 0,
          phase: "ended",
        });
      }),
  );
});
