import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";
import {
  openAiRealtimeDriver,
  RealtimeDriver,
  type ProviderSidebandAttemptObservation,
  type RealtimeProviderDriver,
  type RealtimeSidebandRequest,
} from "./openaiRealtimeDriver.ts";
import { prepareRealtimeSettings } from "./preparedModelSession.ts";
import { preparedSession } from "./testing/preparedSession.ts";

/**
 * OpenAI Realtime's provider requests on Effect's HttpClient and Schedule (#1379): what the
 * call's creation and hang-up send, and when the side connection is attempted again, on the
 * test clock.
 */

/** The test clock's time, as the provider's fakes read it. */
const clock = { now: 0 };

/**
 * Lets native work settle before the clock moves: a fake's promise, a body's read, and the fiber
 * each resumes. It waits 20 turns of the event loop, not a time, so a loaded machine gives that
 * work as many turns as an idle one.
 */
const settleNative = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      let turns = 20;
      const turn = () => (--turns === 0 ? resolve() : void setImmediate(turn));
      setImmediate(turn);
    }),
);

/**
 * Runs `use` on OpenAI's driver on the test's clock, at time 0 when it starts, moving the clock on
 * in `step` ms until it ends. Before each step, native work that settles on the platform's own
 * time (a fake's promise, a body's read) finishes.
 */
function onTestClock<A>(
  driver: Layer.Layer<RealtimeDriver>,
  use: (driver: RealtimeProviderDriver) => Effect.Effect<A>,
  step = 250,
): Effect.Effect<A> {
  return Effect.gen(function* () {
    clock.now = 0;

    const fiber = yield* Effect.forkChild(
      Effect.flatMap(Effect.service(RealtimeDriver), use).pipe(Effect.provide(driver)),
    );

    while (fiber.pollUnsafe() === undefined) {
      yield* settleNative;
      clock.now += step;
      yield* TestClock.adjust(step);
    }

    return yield* Fiber.join(fiber);
  });
}

/** OpenAI's side connection refusal while it has not yet found the call. */
const callNotFound = () =>
  new Response(JSON.stringify({ error: "call_id_not_found" }), {
    status: 404,
    headers: { "x-request-id": "req_sideband" },
  });

/** A transport that answers each side connection attempt with `answer`, noting when it came. */
function sidebandTransport(answer: () => Response) {
  const attempts: number[] = [];

  const transport: typeof fetch = () => {
    attempts.push(clock.now);

    return Promise.resolve(answer());
  };

  return { attempts, transport };
}

/** The side connection of `rtc_call`, with the attempts it observes. */
function connect(
  transport: typeof fetch,
  deadline: Pick<RealtimeSidebandRequest, "retryDeadlineAt">,
  observed: ProviderSidebandAttemptObservation["kind"][] = [],
) {
  return onTestClock(openAiRealtimeDriver(transport), (driver) =>
    driver.connectSideband({
      callId: "rtc_call",
      apiKey: "sk-test",
      emit: () => undefined,
      observeAttempt: ({ kind }) => observed.push(kind),
      ...deadline,
    }),
  );
}

describe("OpenAI Realtime side connection retries", () => {
  it.effect(
    "attempts again every 2 s while OpenAI has not found the call, 38 attempts at most, and fails as the last attempt",
    () =>
      Effect.gen(function* () {
        const sideband = sidebandTransport(callNotFound);
        const observed: ProviderSidebandAttemptObservation["kind"][] = [];

        const result = yield* connect(sideband.transport, { retryDeadlineAt: 1_000_000 }, observed);

        expect(sideband.attempts).toEqual(Array.from({ length: 38 }, (_, n) => n * 2_000));
        expect(observed).toEqual(Array.from({ length: 38 }, () => ["started", "failed"]).flat());
        expect(result).toEqual({
          ok: false,
          failure: {
            kind: "provider_failure",
            stage: "session_setup",
            code: "sideband_call_id_not_found",
            providerStatus: 404,
            requestId: "req_sideband",
            retryable: true,
          },
        });
      }),
  );

  it.effect("retries for 75 s when the request names no deadline", () =>
    Effect.gen(function* () {
      const sideband = sidebandTransport(callNotFound);

      yield* connect(sideband.transport, {});

      expect(sideband.attempts.at(-1)).toBe(74_000);
      expect(sideband.attempts).toHaveLength(38);
    }),
  );

  it.effect("cuts the last pause to the time left and starts no attempt at the deadline", () =>
    Effect.gen(function* () {
      const sideband = sidebandTransport(callNotFound);

      const result = yield* connect(sideband.transport, { retryDeadlineAt: 5_000 });

      expect(sideband.attempts).toEqual([0, 2_000, 4_000]);
      expect(result).toMatchObject({ ok: false, failure: { code: "sideband_call_id_not_found" } });
    }),
  );

  it.effect("attempts a refusal it cannot retry once", () =>
    Effect.gen(function* () {
      const sideband = sidebandTransport(() => new Response("no", { status: 401 }));
      const observed: ProviderSidebandAttemptObservation["kind"][] = [];

      const result = yield* connect(sideband.transport, { retryDeadlineAt: 1_000_000 }, observed);

      expect(sideband.attempts).toEqual([0]);
      expect(observed).toEqual(["started", "failed"]);
      expect(result).toMatchObject({
        ok: false,
        failure: { code: "sideband_connect_rejected", providerStatus: 401, retryable: false },
      });
    }),
  );

  it.effect("starts no attempt once the deadline has passed", () =>
    Effect.gen(function* () {
      const sideband = sidebandTransport(callNotFound);

      const result = yield* onTestClock(openAiRealtimeDriver(sideband.transport), (driver) =>
        Effect.andThen(TestClock.setTime(10_000), () =>
          driver.connectSideband({
            callId: "rtc_call",
            apiKey: "sk-test",
            emit: () => undefined,
            retryDeadlineAt: 10_000,
          }),
        ),
      );

      expect(sideband.attempts).toEqual([]);
      expect(result).toEqual({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "session_setup",
          code: "sideband_connect_failed",
          retryable: true,
        },
      });
    }),
  );
});

/** One request OpenAI received. */
type Received = Readonly<{
  url: string;
  headers: Readonly<Record<string, string>>;
  body: string;
  at: number;
}>;

/** A client that answers each request with `answer()`, `latencyMs` after receiving it. */
function openAi(answer: () => Response, latencyMs = 0) {
  const received: Received[] = [];

  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      received.push({
        url: url.href,
        headers: request.headers,
        body: request.body._tag,
        at: yield* Clock.currentTimeMillis,
      });
      yield* Effect.sleep(latencyMs);

      return HttpClientResponse.fromWeb(request, answer());
    }),
  );

  return { received, layer: Layer.succeed(HttpClient.HttpClient, client) };
}

const unusedTransport: typeof fetch = () => Promise.reject(new Error("unused"));

describe("OpenAI Realtime calls over HttpClient", () => {
  it.effect("creates the call with its key, safety identifier and form, and no trace header", () =>
    Effect.gen(function* () {
      const provider = openAi(
        () =>
          new Response("answer-sdp", {
            status: 201,
            headers: { Location: "https://api.openai.com/v1/realtime/calls/rtc_created" },
          }),
      );

      const result = yield* onTestClock(
        openAiRealtimeDriver(unusedTransport, provider.layer),
        (driver) =>
          driver.createCall({
            apiKey: "sk-test",
            sdp: "v=0",
            session: preparedSession(
              "run_1",
              {
                instructions: { kind: "literal", text: "Interview." },
                operationalInstructions: "",
                tools: [],
              },
              prepareRealtimeSettings({ reasoningEffort: null }),
            ),
          }),
      );

      expect(provider.received).toMatchObject([
        {
          url: "https://api.openai.com/v1/realtime/calls",
          headers: {
            authorization: "Bearer sk-test",
            "openai-safety-identifier": "runtime-server-call",
          },
          body: "FormData",
        },
      ]);
      // Fetch names the form's own content type, with its boundary.
      expect(Object.keys(provider.received[0]?.headers ?? {}).sort()).toEqual([
        "authorization",
        "openai-safety-identifier",
      ]);
      expect(result).toMatchObject({
        ok: true,
        value: { sessionId: "rtc_created", answerSdp: "answer-sdp" },
      });
    }),
  );

  it.effect("hangs up with its key and safety identifier, and no body", () =>
    Effect.gen(function* () {
      const provider = openAi(() => new Response(null, { status: 200 }));

      const result = yield* onTestClock(
        openAiRealtimeDriver(unusedTransport, provider.layer),
        (driver) => driver.hangUp({ apiKey: "sk-test", callId: "rtc_call" }),
      );

      expect(provider.received).toEqual([
        {
          url: "https://api.openai.com/v1/realtime/calls/rtc_call/hangup",
          headers: { authorization: "Bearer sk-test", "openai-safety-identifier": "runtime-close" },
          body: "Empty",
          at: 0,
        },
      ]);
      expect(result).toEqual({ ok: true, value: { status: 200, upstreamRequestId: null } });
    }),
  );

  it.effect("times a hang-up out at its 8 s default", () =>
    Effect.gen(function* () {
      const provider = openAi(() => new Response(null, { status: 200 }), 10_000);

      const result = yield* onTestClock(
        openAiRealtimeDriver(unusedTransport, provider.layer),
        (driver) => driver.hangUp({ apiKey: "sk-test", callId: "rtc_call" }),
      );

      expect(result).toEqual({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "hangup",
          code: "session_release_timed_out",
          retryable: true,
          timeoutMs: 8_000,
        },
      });
    }),
  );
});
