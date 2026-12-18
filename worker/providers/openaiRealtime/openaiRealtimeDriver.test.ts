import { inspect } from "node:util";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "@effect/vitest";
import { Cause, Clock, Effect, Exit, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";

import {
  openAiRealtimeDriver,
  RealtimeDriver,
  type ProviderWebSocket,
  type RealtimeProviderDriver,
  type RealtimeSidebandRequest,
} from "./openaiRealtimeDriver.ts";
import type {
  ProviderSidebandAttemptObservation,
  RealtimeCallRequest,
  RealtimeHangupRequest,
} from "./testing/testDriver.ts";
import { heldClock } from "./testing/heldClock.ts";
import { prepareRealtimeSettings } from "./preparedModelSession.ts";
import { realtimeRecommendedSettings, type RealtimeExecutionSettings } from "./settings.ts";
import { preparedSession as composeSession } from "./testing/preparedSession.ts";

/** A session prepared through the kit, with one literal prompt and one tool. */
function preparedSession(
  input: Readonly<{
    runId: string;
    instructions: string;
    reasoningEffort?: RealtimeExecutionSettings["reasoningEffort"];
  }>,
) {
  return composeSession(
    input.runId,
    {
      instructions: { kind: "literal", text: input.instructions },
      operationalInstructions: "",
      tools: [
        {
          type: "function",
          name: "finish",
          description: "Sample finish description.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
    },
    prepareRealtimeSettings(
      { ...realtimeRecommendedSettings, reasoningEffort: input.reasoningEffort ?? "none" },
      "en",
    ),
  );
}

/** The safety identifier a Run's requests carry: the SHA-256 of its id, as hexadecimal. */
function safetyIdentifierOf(runId: string): string {
  return createHash("sha256").update(`voiceflare-run:${runId}`).digest("hex");
}

/** One operation of OpenAI's driver, through its service, on `transport`. */
function through<A>(
  transport: typeof fetch | undefined,
  use: (driver: RealtimeProviderDriver) => Effect.Effect<A>,
): Effect.Effect<A> {
  return Effect.provide(
    Effect.gen(function* () {
      return yield* use(yield* RealtimeDriver);
    }),
    openAiRealtimeDriver(transport),
  );
}

function createCall({
  fetchImpl,
  ...input
}: RealtimeCallRequest & Readonly<{ fetchImpl?: typeof fetch }>) {
  return through(fetchImpl, (driver) => driver.createCall(input));
}

/** The side connection; interrupting it cancels the acquisition. */
function connectSideband({
  fetchImpl,
  ...input
}: RealtimeSidebandRequest & Readonly<{ fetchImpl?: typeof fetch }>) {
  return through(fetchImpl, (driver) => driver.connectSideband(input));
}

function hangUp({
  fetchImpl,
  ...input
}: RealtimeHangupRequest & Readonly<{ fetchImpl?: typeof fetch }>) {
  return through(fetchImpl, (driver) => driver.hangUp(input));
}

/** One request the driver sent OpenAI's HTTP API. */
type OpenAiRequest = Readonly<{ input: RequestInfo | URL; init: RequestInit | undefined }>;

/**
 * OpenAI's HTTP API at the driver's edge, as a test plays it: `answer` answers each request as
 * OpenAI would, and each request is kept, in order (`requests`).
 */
function openAiEdge(
  answer: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>,
) {
  const requests: OpenAiRequest[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    requests.push({ input, init });

    return answer(input, init);
  };

  return { fetchImpl, requests };
}

/** An answer whose body arrives when `text` settles, as a slow network delivers it. */
function bodyArriving(text: Promise<string>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(await text));
      controller.close();
    },
  });
}

/** An answer whose body never arrives. */
const bodyNeverArriving = () => new ReadableStream<Uint8Array>({ start: () => undefined });

/** An answer whose body is lost on the way: reading it fails with `cause`. */
function bodyLost(cause: Error): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.error(cause);
    },
  });
}

/** The call's identity, as the driver reports it to `onCallIdentified`. */
type CallIdentity = Parameters<NonNullable<RealtimeCallRequest["onCallIdentified"]>>[0];

/**
 * The application's `onCallIdentified`, as a test plays it: each identity reported is kept, in
 * order (`identities`), and the report settles when `persisted` does.
 */
function identityReports(persisted: () => Promise<void> = async () => undefined) {
  const identities: CallIdentity[] = [];

  const onCallIdentified = (identity: CallIdentity) => {
    identities.push(identity);

    return persisted();
  };

  return { onCallIdentified, identities };
}

/**
 * The side connection's socket as the platform hands it over, which keeps what the driver did to
 * it (`used`): how often it was accepted, and each close. `onAccept` runs at each accept, and
 * `releasesListeners` gives it the optional `removeEventListener`.
 */
function providerSocket(
  options: Readonly<{ onAccept?: () => void; releasesListeners?: boolean }> = {},
) {
  const used: {
    accepts: number;
    closes: (readonly [code: number | undefined, reason: string | undefined])[];
  } = {
    accepts: 0,
    closes: [],
  };

  const socket: ProviderWebSocket = {
    readyState: 1,
    accept: () => {
      used.accepts += 1;
      options.onAccept?.();
    },
    send: () => undefined,
    addEventListener: () => undefined,
    ...(options.releasesListeners === true ? { removeEventListener: () => undefined } : {}),
    close: (code, reason) => {
      used.closes.push([code, reason]);
    },
  };

  return { socket, used };
}

/** Starts `operation` in a fiber of its own, which the test joins or interrupts. */
const begin = <A>(operation: Effect.Effect<A>) =>
  Effect.forkChild(operation, { startImmediately: true });

/** Waits on the platform's time until `check` passes, for native work a test cannot step. */
const waitFor = (check: () => void) => Effect.promise(() => vi.waitFor(check));

/** Lets native work settle on the platform's own time: a fake's promise, a body's read. */
const settleNative = TestClock.withLive(Effect.sleep(1));

/**
 * Moves the test clock on by `ms`, in steps of at most `step` ms, letting native work settle
 * before each step and after the last.
 */
const advance = (ms: number, step = ms) =>
  Effect.gen(function* () {
    for (let moved = 0; moved < ms; moved += step) {
      yield* settleNative;
      yield* TestClock.adjust(Math.min(step, ms - moved));
    }

    yield* settleNative;
  });

describe("OpenAI Realtime provider driver", () => {
  it.effect("maps a prepared session without adding provider defaults", () =>
    Effect.gen(function* () {
      const session = preparedSession({
        runId: "run_123",
        instructions: "Prepared instructions",
        reasoningEffort: "medium",
      });
      const safetyIdentifier = safetyIdentifierOf("run_123");

      const { fetchImpl } = openAiEdge(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        ).toBe("https://api.openai.com/v1/realtime/calls");
        const headers = new Headers(init?.headers);
        expect(Object.fromEntries(headers.entries())).toEqual({
          authorization: "Bearer sk-test-secret",
          "openai-safety-identifier": safetyIdentifier,
        });
        const body: unknown = init?.body;

        if (!(body instanceof FormData)) {
          throw new Error("Expected provider session FormData.");
        }

        const providerSessionJson = body.get("session");

        if (typeof providerSessionJson !== "string") {
          throw new Error("Expected a serialized provider session.");
        }

        const providerSession: unknown = JSON.parse(providerSessionJson);

        if (!isRecord(providerSession)) {
          throw new Error("Expected a provider session object.");
        }

        expect(providerSession).toMatchObject({
          model: "gpt-realtime-2.1",
          reasoning: { effort: "medium" },
          output_modalities: ["audio"],
        });
        expect(providerSession.instructions).toContain("Prepared instructions");
        expect(providerSession).not.toHaveProperty("temperature");

        return new Response("answer-sdp", {
          status: 201,
          headers: {
            "Content-Type": "application/vnd.example.sdp",
            Location: "https://api.openai.com/v1/realtime/calls/rtc_provider_call",
            "x-request-id": "req_provider_call",
          },
        });
      });

      expect(
        yield* createCall({
          apiKey: Redacted.make("sk-test-secret"),
          sdp: "v=0",
          session,
          fetchImpl,
        }),
      ).toEqual({
        ok: true,
        value: {
          status: 201,
          answerSdp: "answer-sdp",
          responseContentType: "application/vnd.example.sdp",
          sessionLocation: "https://api.openai.com/v1/realtime/calls/rtc_provider_call",
          sessionId: "rtc_provider_call",
          upstreamRequestId: "req_provider_call",
        },
      });
    }),
  );

  it.effect(
    "a call's key prints, logs and serializes as <redacted>, and its request carries the key",
    () =>
      Effect.gen(function* () {
        const key = "sk-test-printed";
        const authorizations: (string | null)[] = [];

        const { fetchImpl } = openAiEdge(async (_input: RequestInfo | URL, init?: RequestInit) => {
          authorizations.push(new Headers(init?.headers).get("authorization"));

          return new Response("answer-sdp", {
            status: 201,
            headers: { Location: "https://api.openai.com/v1/realtime/calls/rtc_printed" },
          });
        });

        const input = {
          apiKey: Redacted.make(key),
          sdp: "v=0",
          session: preparedSession({ runId: "run_printed", instructions: "Printed instructions" }),
          fetchImpl,
        };

        // What a log line, a printed value or a serialized payload would show of it.
        for (const shown of [
          inspect(input, { depth: 4 }),
          JSON.stringify({ apiKey: input.apiKey }),
          String(input.apiKey),
          `${input.apiKey}`,
        ]) {
          expect(shown).toContain("<redacted>");
          expect(shown).not.toContain(key);
        }

        expect((yield* createCall(input)).ok).toBe(true);
        expect(authorizations).toEqual([`Bearer ${key}`]);
      }),
  );

  it.effect("reports a valid provider call identity before the answer body settles", () =>
    Effect.gen(function* () {
      const answer = acceptanceDeferred<string>();

      // The answer's body arrives only once the test releases it.
      const response = new Response(bodyArriving(answer.promise), {
        status: 201,
        headers: {
          "Content-Type": "application/sdp",
          Location: "https://api.openai.com/v1/realtime/calls/rtc_early_identity",
          "x-request-id": "req_early_identity",
        },
      });

      const { onCallIdentified, identities } = identityReports();

      const result = yield* begin(
        createCall({
          apiKey: Redacted.make("sk-test-secret"),
          sdp: "v=0",
          session: preparedSession({
            runId: "run_123",
            instructions: "Prepared instructions",
          }),
          fetchImpl: openAiEdge(async () => response).fetchImpl,
          onCallIdentified,
        }),
      );

      yield* waitFor(() => expect(identities).toHaveLength(1));
      expect(identities).toEqual([
        {
          status: 201,
          responseContentType: "application/sdp",
          sessionLocation: "https://api.openai.com/v1/realtime/calls/rtc_early_identity",
          sessionId: "rtc_early_identity",
          upstreamRequestId: "req_early_identity",
        },
      ]);
      answer.resolve("answer-sdp");
      expect(yield* Fiber.join(result)).toMatchObject({
        ok: true,
        value: { sessionId: "rtc_early_identity", answerSdp: "answer-sdp" },
      });
    }),
  );

  it.effect(
    "retains early call identity but stops waiting for the answer at the startup deadline",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);

        const response = new Response(bodyNeverArriving(), {
          status: 201,
          headers: {
            "Content-Type": "application/sdp",
            Location: "https://api.openai.com/v1/realtime/calls/rtc_deadline_identity",
          },
        });

        let requestSignal: AbortSignal | null = null;
        const { onCallIdentified, identities } = identityReports();

        const result = yield* begin(
          createCall({
            apiKey: Redacted.make("sk-test-secret"),
            sdp: "v=0",
            session: preparedSession({
              runId: "run_123",
              instructions: "Prepared instructions",
            }),
            deadlineAt: 1_500,
            fetchImpl: openAiEdge(async (_input: RequestInfo | URL, init?: RequestInit) => {
              requestSignal = init?.signal ?? null;

              return response;
            }).fetchImpl,
            onCallIdentified,
          }),
        );

        yield* waitFor(() => expect(identities).toHaveLength(1));
        yield* advance(500);
        expect(yield* Fiber.join(result)).toMatchObject({
          ok: false,
          failure: { code: "provider_call_response_read_failed" },
        });
        const readRequestAborted = () => requestSignal?.aborted;
        expect(readRequestAborted()).toBe(true);
      }),
  );

  it.effect("retains the reported identity when reading the answer body fails", () =>
    Effect.gen(function* () {
      const response = new Response(bodyLost(new Error("response body lost")), {
        status: 201,
        headers: {
          Location: "https://api.openai.com/v1/realtime/calls/rtc_failed_answer",
          "x-request-id": "req_failed_answer",
        },
      });

      const { onCallIdentified, identities } = identityReports();

      expect(
        yield* createCall({
          apiKey: Redacted.make("sk-test-secret"),
          sdp: "v=0",
          session: preparedSession({
            runId: "run_123",
            instructions: "Prepared instructions",
          }),
          fetchImpl: openAiEdge(async () => response).fetchImpl,
          onCallIdentified,
        }),
      ).toMatchObject({
        ok: false,
        failure: {
          code: "provider_call_response_read_failed",
          requestId: "req_failed_answer",
        },
      });
      expect(identities).toEqual([expect.objectContaining({ sessionId: "rtc_failed_answer" })]);
    }),
  );

  it.effect("returns compact secret-safe typed outcomes for provider transport failures", () =>
    Effect.gen(function* () {
      const { fetchImpl } = openAiEdge(async () => {
        throw new Error("Bearer sk-test-secret should not escape");
      });

      const result = yield* createCall({
        apiKey: Redacted.make("sk-test-secret"),
        sdp: "v=0",
        session: preparedSession({
          runId: "run_123",
          instructions: "Prepared instructions",
        }),
        fetchImpl,
      });

      expect(result).toEqual({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "call_creation",
          code: "provider_call_request_failed",
          retryable: true,
        },
      });
      expect(result.ok ? [] : Object.keys(result.failure)).toEqual([
        "kind",
        "stage",
        "code",
        "retryable",
      ]);
      expect(JSON.stringify(result)).not.toContain("sk-test-secret");
    }),
  );

  it.effect("does not carry provider-controlled call failure bodies into typed outcomes", () =>
    Effect.gen(function* () {
      const distinctivePrompt = "Ask the participant about confidential launch plans";

      const result = yield* createCall({
        apiKey: Redacted.make("sk-test-secret"),
        sdp: "v=0",
        session: preparedSession({
          runId: "run_123",
          instructions: distinctivePrompt,
        }),
        fetchImpl: openAiEdge(
          async () =>
            new Response(`Provider rejected instructions: ${distinctivePrompt}`, {
              status: 503,
              headers: { "x-request-id": "req_call_failure" },
            }),
        ).fetchImpl,
      });

      expect(result).toEqual({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "call_creation",
          code: "provider_call_http_503",
          providerStatus: 503,
          requestId: "req_call_failure",
          retryable: true,
        },
      });
      expect(result.ok ? [] : Object.keys(result.failure)).toEqual([
        "kind",
        "stage",
        "code",
        "providerStatus",
        "requestId",
        "retryable",
      ]);
      expect(JSON.stringify(result)).not.toContain(distinctivePrompt);
    }),
  );

  it.effect("normalizes sideband setup failures after bounded call-id retries", () =>
    Effect.gen(function* () {
      const { fetchImpl, requests } = openAiEdge(
        async () =>
          new Response(JSON.stringify({ error: "call_id_not_found", secret: "ek_test_secret" }), {
            status: 404,
            headers: { "x-request-id": "req_sideband" },
          }),
      );

      const events: Array<{ event: string; data: Record<string, unknown> | undefined }> = [];

      const pending = yield* begin(
        connectSideband({
          callId: "rtc_provider_call",
          apiKey: Redacted.make("sk-test-secret"),
          emit: (event, data) => events.push({ event, data }),
          fetchImpl,
        }),
      );

      // Without a deadline the attempts are retried for 75 s.
      yield* advance(75_000, 1_000);
      const result = yield* Fiber.join(pending);

      expect(result).toMatchObject({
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
      expect(requests).toHaveLength(38);
      expect(events.map(({ event }) => event)).toContain("sideband.connect_attempt_rejected");
      expect(JSON.stringify(events)).not.toContain("ek_test_secret");

      const rejectedEvent = events.find(
        ({ event }) => event === "sideband.connect_attempt_rejected",
      );

      // The rejection is reported without OpenAI's response body.
      expect(rejectedEvent?.data).toEqual({
        url: "https://api.openai.com/v1/realtime?call_id=rtc_redacted",
        attemptNumber: 1,
        status: 404,
        upstreamRequestId: "req_sideband",
      });
      expect(result.ok ? [] : Object.keys(result.failure)).toEqual([
        "kind",
        "stage",
        "code",
        "providerStatus",
        "requestId",
        "retryable",
      ]);
    }),
  );

  it.effect("caps sideband retries at 38 attempts every 2 s even with a distant deadline", () =>
    Effect.gen(function* () {
      const attempts: number[] = [];
      const observed: ProviderSidebandAttemptObservation["kind"][] = [];
      let currentTime = 0;

      const { fetchImpl } = openAiEdge(() => {
        attempts.push(currentTime);

        return new Response(JSON.stringify({ error: "call_id_not_found" }), {
          status: 404,
          headers: { "x-request-id": "req_sideband" },
        });
      });

      const pending = yield* begin(
        connectSideband({
          callId: "rtc_provider_call",
          apiKey: Redacted.make("sk-test-secret"),
          emit: () => undefined,
          observeAttempt: ({ kind }) => observed.push(kind),
          retryDeadlineAt: 1_000_000,
          fetchImpl,
        }),
      );

      while (pending.pollUnsafe() === undefined) {
        yield* settleNative;
        currentTime += 1_000;
        yield* TestClock.adjust(1_000);
      }

      const result = yield* Fiber.join(pending);

      expect(attempts).toEqual(Array.from({ length: 38 }, (_, n) => n * 2_000));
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

  it.effect.each([
    { refusal: "a 401", status: 401, body: () => "no" },
    { refusal: "a 403 whose body is lost", status: 403, body: () => bodyLost(new Error("reset")) },
    { refusal: "a 404 about something else", status: 404, body: () => "no such route" },
    { refusal: "a 422", status: 422, body: () => "no" },
  ])("attempts a sideband refused for good once: $refusal", ({ status, body }) =>
    Effect.gen(function* () {
      const observed: ProviderSidebandAttemptObservation["kind"][] = [];
      const { fetchImpl, requests } = openAiEdge(async () => new Response(body(), { status }));

      const pending = yield* begin(
        connectSideband({
          callId: "rtc_provider_call",
          apiKey: Redacted.make("sk-test-secret"),
          emit: () => undefined,
          observeAttempt: ({ kind }) => observed.push(kind),
          retryDeadlineAt: 30_000,
          fetchImpl,
        }),
      );

      yield* advance(30_000, 1_000);

      expect(yield* Fiber.join(pending)).toEqual({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "session_setup",
          code: "sideband_connect_rejected",
          providerStatus: status,
          retryable: false,
        },
      });
      expect(requests).toHaveLength(1);
      expect(observed).toEqual(["started", "failed"]);
    }),
  );

  it.effect.each([
    { trouble: "a connection error", fail: () => Promise.reject(new TypeError("reset")) },
    { trouble: "a 429", fail: () => new Response("slow down", { status: 429 }) },
    {
      trouble: "a 429 whose body stalls",
      fail: () => new Response(bodyNeverArriving(), { status: 429 }),
    },
    { trouble: "a 503", fail: () => new Response("unavailable", { status: 503 }) },
    {
      trouble: "a 404 whose body is lost",
      fail: () => new Response(bodyLost(new Error("reset")), { status: 404 }),
    },
  ])("opens the sideband on its next attempt, 2 s after $trouble", ({ fail }) =>
    Effect.gen(function* () {
      const { socket, used } = providerSocket();
      const upgrade = new Response(null);
      Object.defineProperty(upgrade, "webSocket", { value: socket });
      let answers = 0;

      const { fetchImpl, requests } = openAiEdge(() => {
        answers += 1;

        return answers === 1 ? fail() : upgrade;
      });

      const pending = yield* begin(
        connectSideband({
          callId: "rtc_provider_call",
          apiKey: Redacted.make("sk-test-secret"),
          emit: () => undefined,
          retryDeadlineAt: 30_000,
          fetchImpl,
        }),
      );

      yield* advance(1_999);
      const beforeThePauseEnds = requests.length;
      yield* advance(1);
      const opened = pending.pollUnsafe();

      expect({ beforeThePauseEnds, attempts: requests.length }).toEqual({
        beforeThePauseEnds: 1,
        attempts: 2,
      });
      expect(opened).toEqual(Exit.succeed({ ok: true, value: socket }));
      // The failed attempt's request is released; the open connection's is left alone.
      expect(requests.map(({ init }) => init?.signal?.aborted)).toEqual([true, false]);
      expect(used).toEqual({ accepts: 1, closes: [] });
    }),
  );

  it.effect.each([
    {
      trouble: "connection errors",
      fail: () => Promise.reject(new TypeError("reset")),
      failure: { code: "sideband_connect_failed", retryable: true },
    },
    {
      trouble: "503 answers",
      fail: () =>
        new Response("unavailable", { status: 503, headers: { "x-request-id": "req_sideband" } }),
      failure: {
        code: "sideband_connect_rejected",
        providerStatus: 503,
        requestId: "req_sideband",
        retryable: true,
      },
    },
  ])(
    "retries the sideband every 2 s through $trouble and fails at the deadline with their cause",
    ({ fail, failure }) =>
      Effect.gen(function* () {
        const attempts: number[] = [];
        let currentTime = 0;

        const { fetchImpl } = openAiEdge(() => {
          attempts.push(currentTime);

          return fail();
        });

        const pending = yield* begin(
          connectSideband({
            callId: "rtc_provider_call",
            apiKey: Redacted.make("sk-test-secret"),
            emit: () => undefined,
            retryDeadlineAt: 30_000,
            fetchImpl,
          }),
        );

        while (pending.pollUnsafe() === undefined) {
          yield* settleNative;
          currentTime += 500;
          yield* TestClock.adjust(500);
        }

        expect({ attempts, endedAt: currentTime, result: yield* Fiber.join(pending) }).toEqual({
          attempts: Array.from({ length: 15 }, (_, n) => n * 2_000),
          endedAt: 30_000,
          result: {
            ok: false,
            failure: { kind: "provider_failure", stage: "session_setup", ...failure },
          },
        });
      }),
  );

  it.effect("starts no sideband attempt once the deadline has passed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000);
      const { fetchImpl, requests } = openAiEdge(async () => new Response("no", { status: 404 }));

      const result = yield* connectSideband({
        callId: "rtc_provider_call",
        apiKey: Redacted.make("sk-test-secret"),
        emit: () => undefined,
        retryDeadlineAt: 10_000,
        fetchImpl,
      });

      expect(requests).toHaveLength(0);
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

  it.effect("honors a Runtime finalization deadline while retrying sideband setup", () =>
    Effect.gen(function* () {
      const { fetchImpl, requests } = openAiEdge(
        async () =>
          new Response(JSON.stringify({ error: "call_id_not_found" }), {
            status: 404,
          }),
      );

      const result = yield* begin(
        connectSideband({
          callId: "rtc_provider_call",
          apiKey: Redacted.make("sk-test-secret"),
          emit: () => undefined,
          fetchImpl,
          retryDeadlineAt: 5_000,
        }),
      );

      // Attempts at 0, 2 s and 4 s; the last pause is cut to the 1 s left before the deadline.
      yield* advance(4_999, 250);
      expect(requests).toHaveLength(3);
      expect(result.pollUnsafe()).toBeUndefined();
      yield* advance(1);
      expect(yield* Fiber.join(result)).toMatchObject({
        ok: false,
        failure: { code: "sideband_call_id_not_found" },
      });
      expect(requests).toHaveLength(3);
    }),
  );

  it.effect("bounds an individual sideband connection attempt by its deadline", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      let requestSignal: AbortSignal | null = null;

      const { fetchImpl } = openAiEdge(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = init?.signal ?? null;
            requestSignal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      );

      const result = yield* begin(
        connectSideband({
          callId: "rtc_provider_call",
          apiKey: Redacted.make("sk-test-secret"),
          emit: () => undefined,
          fetchImpl,
          retryDeadlineAt: 1_500,
        }),
      );

      yield* advance(500);

      expect(yield* Fiber.join(result)).toMatchObject({
        ok: false,
        failure: { code: "sideband_connect_failed", retryable: false },
      });
      const readRequestAborted = () => requestSignal?.aborted;
      expect(readRequestAborted()).toBe(true);
    }),
  );

  it.effect.each(["accept", "accept_failure"] as const)(
    "cancels acquisition and releases an ignored-abort late upgrade during %s",
    (trigger) =>
      Effect.gen(function* () {
        const { socket, used } = providerSocket({
          onAccept: () => {
            if (trigger === "accept_failure") throw new Error("native_late_accept_failed");
          },
          releasesListeners: true,
        });

        let finish: (response: Response) => void = () => {};
        let requestSignal: AbortSignal | null | undefined;

        const reply = new Promise<Response>((resolve) => {
          finish = resolve;
        });

        const operation = yield* begin(
          connectSideband({
            callId: "rtc_cancelled",
            apiKey: Redacted.make("test-key"),
            emit: () => {},
            fetchImpl: async (_url, init) => {
              requestSignal = init?.signal;

              return reply;
            },
          }),
        );

        yield* waitFor(() => expect(requestSignal).toBeDefined());
        yield* Fiber.interrupt(operation);
        expect(Exit.isSuccess(yield* Fiber.await(operation))).toBe(false);
        expect(requestSignal?.aborted).toBe(true);
        const response = new Response(null);
        Object.defineProperty(response, "webSocket", { value: socket });
        finish(response);
        yield* waitFor(() =>
          expect(used.closes).toContainEqual([1000, "sideband_acquisition_cancelled"]),
        );
        expect(used.accepts).toBe(1);
      }),
  );

  it.effect("cancels a pending retry without attempting the call again", () =>
    Effect.gen(function* () {
      const { fetchImpl, requests } = openAiEdge(
        async () => new Response("call_id_not_found", { status: 404 }),
      );

      const operation = yield* begin(
        connectSideband({
          callId: "rtc_retry_cancelled",
          apiKey: Redacted.make("test-key"),
          emit: () => {},
          fetchImpl,
        }),
      );

      yield* waitFor(() => expect(requests).toHaveLength(1));
      yield* Fiber.interrupt(operation);
      expect(Exit.isSuccess(yield* Fiber.await(operation))).toBe(false);
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect(
    "closes an upgrade that arrives at the attempt's deadline, before the attempt takes it",
    () =>
      Effect.gen(function* () {
        const clock = heldClock(1_000);

        const { socket, used } = providerSocket();

        const reply = acceptanceDeferred<Response>();
        const { fetchImpl, requests } = openAiEdge(() => reply.promise);

        const result = yield* begin(
          clock.provide(
            connectSideband({
              callId: "rtc_upgrade_at_deadline",
              apiKey: Redacted.make("test-key"),
              emit: () => {},
              fetchImpl,
              retryDeadlineAt: 1_500,
            }),
          ),
        );

        yield* settleNative;
        expect(requests).toHaveLength(1);
        // The upgrade arrives at the deadline, before the deadline's timer runs.
        clock.set(1_500);
        const response = new Response(null);
        Object.defineProperty(response, "webSocket", { value: socket });
        reply.resolve(response);
        expect(yield* Fiber.join(result)).toEqual({
          ok: false,
          failure: {
            kind: "provider_failure",
            stage: "session_setup",
            code: "sideband_connect_failed",
            retryable: false,
          },
        });
        expect(used.closes).toEqual([[1000, "sideband_acquisition_cancelled"]]);
      }),
  );

  it.effect(
    "rejects an upgrade whose optional listener-release capability violates the consumer contract",
    () =>
      Effect.gen(function* () {
        const response = new Response(null);
        Object.defineProperty(response, "webSocket", {
          value: {
            readyState: 1,
            accept: () => {},
            send: () => {},
            addEventListener: () => {},
            close: () => {},
            removeEventListener: 42,
          },
        });
        expect(
          yield* connectSideband({
            callId: "rtc_invalid_socket",
            apiKey: Redacted.make("test-key"),
            emit: () => {},
            fetchImpl: async () => response,
          }),
        ).toEqual({
          ok: false,
          failure: {
            kind: "provider_failure",
            stage: "session_setup",
            code: "sideband_connect_rejected",
            providerStatus: 200,
            retryable: false,
          },
        });
      }),
  );

  it.effect("releases an accepted sideband socket when its admission diagnostic throws", () =>
    Effect.gen(function* () {
      const { socket, used } = providerSocket();

      const response = new Response(null);
      Object.defineProperty(response, "webSocket", { value: socket });
      const { fetchImpl, requests } = openAiEdge(async () => response);

      const exit = yield* Effect.exit(
        connectSideband({
          callId: "rtc_admission_failed",
          apiKey: Redacted.make("test-key"),
          emit: (event) => {
            if (event === "sideband.connect_attempt_accepted")
              throw new Error("admission_diagnostic_failed");
          },
          fetchImpl,
        }),
      );

      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(
        new Error("admission_diagnostic_failed"),
      );
      expect(requests).toHaveLength(1);
      expect(used.closes).toContainEqual([1000, "sideband_acquisition_failed"]);
    }),
  );

  it.effect("accepts and returns a provider sideband socket", () =>
    Effect.gen(function* () {
      const { socket, used } = providerSocket();

      const response = new Response(null, {
        status: 200,
        headers: { "x-request-id": "req_sideband_connected" },
      });

      Object.defineProperty(response, "webSocket", { value: socket });
      const events: Array<{ event: string; data: Record<string, unknown> | undefined }> = [];

      const result = yield* connectSideband({
        callId: "rtc_provider_call",
        apiKey: Redacted.make("sk-test-secret"),
        emit: (event, data) => events.push({ event, data }),
        fetchImpl: openAiEdge(async () => response).fetchImpl,
      });

      expect(result).toEqual({ ok: true, value: socket });
      expect(used.accepts).toBe(1);

      const acceptedEvent = events.find(
        ({ event }) => event === "sideband.connect_attempt_accepted",
      );

      expect(acceptedEvent?.data).toMatchObject({
        attemptNumber: 1,
        upstreamRequestId: "req_sideband_connected",
      });
    }),
  );

  it.effect(
    "admits late native identity once after the caller cutoff without reading late SDP",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const headers = acceptanceDeferred<Response>();

        const response = new Response("late-answer", {
          status: 201,
          headers: {
            Location: "https://api.openai.com/v1/realtime/calls/rtc_late_headers",
          },
        });

        const { onCallIdentified, identities } = identityReports();
        const retained: Promise<void>[] = [];
        const { fetchImpl, requests } = openAiEdge(() => headers.promise);

        const result = yield* begin(
          createCall({
            apiKey: Redacted.make("test"),
            sdp: "offer",
            session: preparedSession({
              runId: "late",
              instructions: "Instructions",
            }),
            deadlineAt: 1_010,
            fetchImpl,
            onCallIdentified,
            retainCallIdentity: (task) => retained.push(task),
          }),
        );

        yield* advance(10);
        expect(yield* Fiber.join(result)).toMatchObject({
          ok: false,
          failure: { code: "provider_call_request_failed" },
        });
        expect(identities).toEqual([]);
        headers.resolve(response);
        yield* Effect.promise(() => Promise.all(retained));
        expect(identities).toEqual([expect.objectContaining({ sessionId: "rtc_late_headers" })]);
        // The late answer's SDP is never read.
        expect(response.bodyUsed).toBe(false);
        expect(requests).toHaveLength(1);
      }),
  );

  it.effect("keeps the original cutoff while identity persistence is pending", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const persistence = acceptanceDeferred<void>();

      const response = new Response("answer", {
        status: 201,
        headers: {
          Location: "https://api.openai.com/v1/realtime/calls/rtc_pending_persistence",
        },
      });

      const { onCallIdentified, identities } = identityReports(() => persistence.promise);
      const retained: Promise<void>[] = [];

      const result = yield* begin(
        createCall({
          apiKey: Redacted.make("test"),
          sdp: "offer",
          session: preparedSession({
            runId: "pending",
            instructions: "Instructions",
          }),
          deadlineAt: 1_010,
          fetchImpl: openAiEdge(async () => response).fetchImpl,
          onCallIdentified,
          retainCallIdentity: (task) => retained.push(task),
        }),
      );

      yield* advance(10);
      expect(yield* Fiber.join(result)).toMatchObject({
        ok: false,
        failure: { code: "provider_call_response_read_failed" },
      });
      persistence.resolve();
      yield* Effect.promise(() => Promise.all(retained));
      expect(identities).toHaveLength(1);
      // The answer's SDP is never read once the caller stopped waiting.
      expect(response.bodyUsed).toBe(false);
    }),
  );

  it.effect(
    "dispatches neither expired creates nor replacement mutations after uncertain hangup",
    () =>
      Effect.gen(function* () {
        const { fetchImpl, requests } = openAiEdge(async () => {
          throw new TypeError("lost reply");
        });

        expect(
          yield* createCall({
            apiKey: Redacted.make("test"),
            sdp: "offer",
            session: preparedSession({
              runId: "expired",
              instructions: "Instructions",
            }),
            // A deadline the test clock, at 0, has passed.
            deadlineAt: -1,
            fetchImpl,
          }),
        ).toMatchObject({ ok: false, failure: { code: "provider_call_request_failed" } });
        expect(requests).toHaveLength(0);
        expect(
          yield* hangUp({
            apiKey: Redacted.make("test"),
            callId: "rtc_once",
            runId: "run_hangup",
            fetchImpl,
          }),
        ).toMatchObject({
          ok: false,
          failure: { code: "session_release_uncertain" },
        });
        expect(requests).toHaveLength(1);
      }),
  );

  it.effect("sends each Run's own safety identifier on its call and its hang-up", () =>
    Effect.gen(function* () {
      const { fetchImpl, requests } = openAiEdge((input) =>
        String(input).endsWith("/hangup")
          ? new Response(null, { status: 200 })
          : new Response("answer-sdp", {
              status: 201,
              headers: { Location: "https://api.openai.com/v1/realtime/calls/rtc_safety" },
            }),
      );

      const call = (runId: string) =>
        createCall({
          apiKey: Redacted.make("sk-test-secret"),
          sdp: "v=0",
          session: preparedSession({ runId, instructions: "Prepared instructions" }),
          fetchImpl,
        });

      const hangUpOf = (runId: string | null) =>
        hangUp({ apiKey: Redacted.make("sk-test-secret"), callId: "rtc_safety", runId, fetchImpl });

      expect(yield* call("participant@example.com")).toMatchObject({ ok: true });
      expect(yield* hangUpOf("participant@example.com")).toMatchObject({ ok: true });
      expect(yield* call("run_other")).toMatchObject({ ok: true });
      expect(yield* hangUpOf("run_other")).toMatchObject({ ok: true });
      // A call whose Run can no longer be read is hung up without one.
      expect(yield* hangUpOf(null)).toMatchObject({ ok: true });

      const identifiers = requests.map(({ init }) =>
        new Headers(init?.headers).get("openai-safety-identifier"),
      );
      const [firstCall, firstHangUp, otherCall, otherHangUp, unknownHangUp] = identifiers;

      expect(firstCall).toMatch(/^[0-9a-f]{64}$/);
      expect(firstHangUp).toBe(firstCall);
      expect(otherCall).toMatch(/^[0-9a-f]{64}$/);
      expect(otherHangUp).toBe(otherCall);
      expect(otherCall).not.toBe(firstCall);
      expect(unknownHangUp).toBeNull();
      // Nothing of the Run's id, which an application may build from its participant, is sent.
      expect(firstCall).toBe(safetyIdentifierOf("participant@example.com"));
      expect(identifiers.join(" ")).not.toContain("participant");
    }),
  );

  it.effect("finishes hangup from headers with an unused stalled body", () =>
    Effect.gen(function* () {
      const response = new Response(new ReadableStream({ start() {} }), { status: 200 });
      const received: Readonly<{ url: string; headers: Record<string, string>; body: unknown }>[] =
        [];

      expect(
        yield* hangUp({
          apiKey: Redacted.make("test"),
          callId: "rtc_headers",
          runId: "run_hangup",
          fetchImpl: openAiEdge(async (input: RequestInfo | URL, init?: RequestInit) => {
            received.push({
              url:
                typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
              headers: Object.fromEntries(new Headers(init?.headers).entries()),
              body: init?.body ?? null,
            });

            return response;
          }).fetchImpl,
        }),
      ).toEqual({ ok: true, value: { status: 200, upstreamRequestId: null } });
      expect(received).toEqual([
        {
          url: "https://api.openai.com/v1/realtime/calls/rtc_headers/hangup",
          headers: {
            authorization: "Bearer test",
            "openai-safety-identifier": safetyIdentifierOf("run_hangup"),
          },
          body: null,
        },
      ]);
      // The stalled body is never read: the hang-up finishes from the headers.
      expect(response.bodyUsed).toBe(false);
    }),
  );

  it.effect("times a hang-up out at its 8 s default", () =>
    Effect.gen(function* () {
      const { fetchImpl } = openAiEdge(
        (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      );

      const startedAt = yield* Clock.currentTimeMillis;

      const pending = yield* begin(
        hangUp({
          apiKey: Redacted.make("sk-test-secret"),
          callId: "rtc_provider_call",
          runId: "run_hangup",
          fetchImpl,
        }),
      );

      yield* advance(7_999, 1_000);
      expect(pending.pollUnsafe()).toBeUndefined();
      yield* advance(1);

      expect(yield* Fiber.join(pending)).toEqual({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "hangup",
          code: "session_release_timed_out",
          retryable: true,
          timeoutMs: 8_000,
        },
      });
      expect((yield* Clock.currentTimeMillis) - startedAt).toBe(8_000);
    }),
  );

  it.effect("bounds an uncancellable hangup wait and never redispatches after its late reply", () =>
    Effect.gen(function* () {
      const response = acceptanceDeferred<Response>();
      const { fetchImpl, requests } = openAiEdge(() => response.promise);

      const result = yield* begin(
        hangUp({
          apiKey: Redacted.make("test"),
          callId: "rtc_late_hangup",
          runId: "run_hangup",
          timeoutMs: 10,
          fetchImpl,
        }),
      );

      yield* advance(10);
      expect(yield* Fiber.join(result)).toMatchObject({
        ok: false,
        failure: { code: "session_release_timed_out", timeoutMs: 10 },
      });
      response.resolve(new Response(null, { status: 200 }));
      yield* advance(1);
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("rejects late hangup headers even when the timer has not been delivered", () =>
    Effect.gen(function* () {
      const clock = heldClock(1_000);
      const headers = acceptanceDeferred<Response>();
      const { fetchImpl, requests } = openAiEdge(() => headers.promise);

      const result = yield* begin(
        clock.provide(
          hangUp({
            apiKey: Redacted.make("test"),
            callId: "rtc_original_cutoff",
            runId: "run_hangup",
            timeoutMs: 10,
            fetchImpl,
          }),
        ),
      );

      clock.set(1_020);
      headers.resolve(new Response(null, { status: 200 }));
      expect(yield* Fiber.join(result)).toMatchObject({
        ok: false,
        failure: { code: "session_release_timed_out", timeoutMs: 10 },
      });
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("normalizes hangup timeout outcomes", () =>
    Effect.gen(function* () {
      const { fetchImpl } = openAiEdge(
        (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      );

      const resultPromise = yield* begin(
        hangUp({
          apiKey: Redacted.make("sk-test-secret"),
          callId: "rtc_provider_call",
          runId: "run_hangup",
          timeoutMs: 5,
          fetchImpl,
        }),
      );

      yield* advance(5);

      expect(yield* Fiber.join(resultPromise)).toEqual({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "hangup",
          code: "session_release_timed_out",
          retryable: true,
          timeoutMs: 5,
        },
      });
      const result = yield* Fiber.join(resultPromise);
      expect(result.ok ? [] : Object.keys(result.failure)).toEqual([
        "kind",
        "stage",
        "code",
        "retryable",
        "timeoutMs",
      ]);
    }),
  );

  it.effect("classifies a hangup request without a response as uncertain", () =>
    Effect.gen(function* () {
      const result = yield* hangUp({
        apiKey: Redacted.make("sk-test-secret"),
        callId: "rtc_provider_call",
        runId: "run_hangup",
        fetchImpl: openAiEdge(async () => {
          throw new TypeError("network connection reset");
        }).fetchImpl,
      });

      expect(result).toEqual({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "hangup",
          code: "session_release_uncertain",
          retryable: true,
        },
      });
    }),
  );

  it.effect("does not carry provider-controlled hangup bodies into typed outcomes", () =>
    Effect.gen(function* () {
      const result = yield* hangUp({
        apiKey: Redacted.make("sk-test-secret"),
        callId: "rtc_provider_call",
        runId: "run_hangup",
        fetchImpl: openAiEdge(
          async () =>
            new Response("Bearer sk-test-secret provider unavailable", {
              status: 503,
              headers: { "x-request-id": "req_hangup_failure" },
            }),
        ).fetchImpl,
      });

      expect(result).toMatchObject({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "hangup",
          code: "session_release_failed",
          providerStatus: 503,
          requestId: "req_hangup_failure",
          retryable: true,
        },
      });
      expect(result.ok ? [] : Object.keys(result.failure)).toEqual([
        "kind",
        "stage",
        "code",
        "providerStatus",
        "requestId",
        "retryable",
      ]);
      expect(JSON.stringify(result)).not.toContain("sk-test-secret");
    }),
  );

  it.effect("keeps a generic hangup 404 as an unconfirmed provider failure", () =>
    Effect.gen(function* () {
      const result = yield* hangUp({
        apiKey: Redacted.make("sk-test-secret"),
        callId: "rtc_provider_call",
        runId: "run_hangup",
        fetchImpl: openAiEdge(
          async () =>
            new Response("not found", {
              status: 404,
              headers: { "x-request-id": "req_hangup_not_found" },
            }),
        ).fetchImpl,
      });

      expect(result).toEqual({
        ok: false,
        failure: {
          kind: "provider_failure",
          stage: "hangup",
          code: "session_release_failed",
          providerStatus: 404,
          requestId: "req_hangup_not_found",
          retryable: false,
        },
      });
    }),
  );
});

interface RecordGuard {
  (value: unknown): value is Record<string, unknown>;
}

const isRecord: RecordGuard = (value): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

function acceptanceDeferred<Value>() {
  let resolve: ((value: Value) => void) | undefined;

  const promise = new Promise<Value>((done) => {
    resolve = done;
  });

  return {
    promise,
    resolve(value: Value) {
      if (resolve === undefined) throw new Error("promise_not_initialized");
      resolve(value);
    },
  };
}
