/**
 * Two Starts of one Run that overlap while the application confirms the first: whichever is
 * refused, the object keeps the Run the other creates, and the Starts create one call between
 * them. Each test opens a real host in Node over an in-memory storage (`memoryState.testing.ts`),
 * with OpenAI's call the Realtime test driver at its edge and an application whose confirmation of
 * each Start waits until the test lets it answer. Time is a `TestClock` the test moves itself.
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
import { hostLayer, openHost } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { HostDelivery } from "./services.ts";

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
 * created on it.
 */
const hostWith = (confirmations: ReturnType<typeof confirmation>[]) =>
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
      hostLayer(
        state,
        { OPENAI_API_KEY: Redacted.make("test-key") },
        declareRuntime({ "provider-led": [hostedRealtimeOn({ driver })] }),
        { delivery: Layer.succeed(HostDelivery, application(confirmations)) },
      ),
    );

    return { host, state, calls, listening: Effect.promise(() => side.listening) };
  });

/** A Start on `host`, running until it is answered, by its outcome: the run id or the refusal. */
const startOn = (host: Effect.Success<ReturnType<typeof hostWith>>["host"]) =>
  Effect.forkChild(
    host.methods.startRun(startBody).pipe(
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
