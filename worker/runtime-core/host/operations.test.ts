/**
 * The host's operations decode their requests where they act on them, and refuse what does not
 * decode before it reaches the Run. Each test opens a real host in Node over an in-memory storage
 * (`memoryState.testing.ts`) and starts a Run on it, with OpenAI's call a stand-in at its edge
 * (`testDriver.ts`) and an application that stores every delivery; what the Run did is read from
 * its answers, its state and its diagnostic log.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted, Result, Schema } from "effect";
import { realtimeTestDriver } from "../../providers/openaiRealtime/testing/testDriver.ts";
import { providerSuccess } from "../../runtime/providerOutcomes.ts";
import { realtimeRecommendedSettings } from "../../providers/openaiRealtime/settings.ts";
import { createProviderLedInput } from "../../runtime/testing/providerLedSamples.ts";
import { storingDelivery } from "../../runtime/testing/storingDelivery.ts";
import type { RuntimeDelivery } from "../../runtime/runtimeDelivery.ts";
import type { ProviderWebSocket } from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import { RuntimeRefused } from "../../shared/contracts/runtime.ts";
import {
  applicationDeliveryTarget,
  type HostedStartRequest,
} from "../../shared/contracts/runtimeDelivery.ts";
import { loose, read } from "../../shared/testing/schemaReads.ts";
import { declareRuntime } from "./declaration.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { hostLayer, openHost, type OpenHost } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import type { RunControllerMethods } from "./operations.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { HostDelivery, type HostEnvironment } from "./services.ts";

const runId = "run-1";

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
  startupExpiresAt: Date.now() + 30_000,
  deliveryTarget: applicationDeliveryTarget(runId),
  executionSettings: realtimeRecommendedSettings,
  language: "en",
};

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

  return { connect: async () => providerSuccess(socket), listening };
}

/** What a test may change of the host: its environment's provider keys, and the Start it sends. */
type HostOptions = Readonly<{ keys?: HostEnvironment; start?: HostedStartRequest }>;

/**
 * A host with its Run started: OpenAI accepts the call and its side connection opens. The
 * application stores every delivery unless a test gives another, and the environment holds
 * OpenAI's key unless a test gives other keys.
 */
const startedHost = (delivery: RuntimeDelivery = storingDelivery(), options: HostOptions = {}) =>
  Effect.gen(function* () {
    const side = sideConnection();

    const driver = realtimeTestDriver({
      createCall: async () =>
        providerSuccess({
          status: 201,
          answerSdp: "answer-sdp",
          responseContentType: "application/sdp",
          sessionLocation: "https://provider.test/rtc_operations",
          sessionId: "rtc_operations",
          upstreamRequestId: "req_call",
        }),
      connectSideband: side.connect,
    });

    const state = memoryHostState();

    const host = yield* openHost(
      state,
      hostLayer(
        state,
        options.keys ?? { OPENAI_API_KEY: Redacted.make("test-key") },
        declareRuntime({
          "provider-led": [hostedRealtimeOn({ driver })],
        }),
        {
          delivery: Layer.succeed(HostDelivery, delivery),
          diagnosticLog: RunDiagnosticLog.readable,
        },
      ),
    );

    const started = yield* Effect.result(host.methods.startRun(options.start ?? startBody));

    return { host, started, listening: Effect.promise(() => side.listening) };
  });

/** A host with its Run live: started, its side connection open and the browser's audio ready. */
const liveHost = Effect.gen(function* () {
  const { host, listening } = yield* startedHost();
  yield* listening;
  yield* host.methods.reportMediaReady(runId);

  return host;
});

/** An operation's answer, or the fields of its refusal. */
const outcomeOf = <Value>(operation: Effect.Effect<Value, RuntimeRefused>) =>
  operation.pipe(
    Effect.map((answered) => ({ answered })),
    Effect.catch((refused) => Effect.succeed({ refused: { ...refused } })),
  );

/** A refusal's fields, as `outcomeOf` reads them. */
const refusal = (status: number, error: string) => ({
  refused: { ...new RuntimeRefused({ status, error }) },
});

/**
 * The operations a test sends a value their types refuse to, as a caller across RPC could: the
 * host decodes each where it acts on it. Its methods take the operations' own as they are.
 */
type AsSent = {
  stopRun(runId: string, stop: unknown): ReturnType<RunControllerMethods["stopRun"]>;
  reportPresence(
    runId: string,
    mediaPresent: unknown,
  ): ReturnType<RunControllerMethods["reportPresence"]>;
};

const asSent = (operations: AsSent) => operations;

/** The live event that tells the page the Run's Ending started, as its event stream sends it. */
const endingEvent = /event: runtime\.ending\ndata: ([^\n]*)\n/u;

const Ending = loose({ endReason: Schema.String, source: Schema.String });

/**
 * The end reason and source the Run's Ending names, from the Run's live events, which its event
 * stream replays from the start; null when the stream ends without one.
 */
const ending = (host: OpenHost) =>
  Effect.gen(function* () {
    const reader = (yield* host.methods.openRunEvents(runId, { durationMs: "60000" })).getReader();
    const decoder = new TextDecoder();
    let text = "";
    let done = false;

    while (!done && !endingEvent.test(text)) {
      const chunk = yield* Effect.promise(() => reader.read());
      done = chunk.done;
      text += decoder.decode(chunk.value, { stream: !done });
    }

    yield* Effect.promise(() => reader.cancel());
    const data = endingEvent.exec(text)?.[1];

    if (data === undefined) return null;
    const { endReason, source } = Ending.pipe(read)(JSON.parse(data));

    return { endReason, source };
  });

/** The Run's phase, from its state. */
const phaseOf = (host: OpenHost) =>
  Effect.map(host.methods.readState(runId), (state) => state?.phase ?? null);

describe("the host's operations decode their requests", () => {
  it.effect("a media report reaches the started Run, which goes live, and is answered ok", () =>
    Effect.gen(function* () {
      const { host, listening } = yield* startedHost();
      yield* listening;

      expect(yield* phaseOf(host)).toBe("starting");
      expect(yield* outcomeOf(host.methods.reportMediaReady(runId))).toEqual({
        answered: { ok: true },
      });
      expect(yield* phaseOf(host)).toBe("live");
    }),
  );

  it.effect.each([
    { stop: { endReason: "participant_stopped", source: "lab_page" }, source: "lab_page" },
    { stop: { endReason: "timebox_reached" }, source: "browser_request" },
    { stop: { endReason: "timebox_reached", source: "" }, source: "browser_request" },
    { stop: { endReason: "timebox_reached", source: 7 }, source: "browser_request" },
    { stop: { endReason: "timebox_reached", source: null }, source: "browser_request" },
    { stop: { endReason: "timebox_reached", source: { kind: "lab" } }, source: "browser_request" },
  ])(
    "a Stop names one of the end reasons, and its source only when it is nonempty text: %j",
    ({ stop, source }) =>
      Effect.gen(function* () {
        const host = yield* liveHost;

        expect(yield* outcomeOf(asSent(host.methods).stopRun(runId, stop))).toMatchObject({
          answered: { accepted: true },
        });
        expect(yield* ending(host)).toEqual({ endReason: stop.endReason, source });
      }),
  );

  it.effect.each([
    {},
    { endReason: "participant_left" },
    { endReason: 3 },
    // Only a silence limit ends a Run as silent.
    { endReason: "participant_silent" },
  ])(
    "a Stop without one of the end reasons a Stop may name is refused before it reaches the Run: %j",
    (stop) =>
      Effect.gen(function* () {
        const host = yield* liveHost;

        expect(yield* outcomeOf(asSent(host.methods).stopRun(runId, stop))).toEqual(
          refusal(400, "invalid_end_reason"),
        );
        expect(yield* phaseOf(host)).toBe("live");
      }),
  );

  it.effect("a presence report says whether the browser's media is present, as a boolean", () =>
    Effect.gen(function* () {
      const host = yield* liveHost;

      expect(yield* outcomeOf(host.methods.reportPresence(runId, false))).toMatchObject({
        answered: { accepted: true },
      });

      const refused = [];

      for (const mediaPresent of [undefined, "true", 1])
        refused.push(yield* outcomeOf(asSent(host.methods).reportPresence(runId, mediaPresent)));

      expect(refused).toEqual([
        refusal(400, "invalid_runtime_presence_request"),
        refusal(400, "invalid_runtime_presence_request"),
        refusal(400, "invalid_runtime_presence_request"),
      ]);
    }),
  );

  it.effect(
    "an operation its Run failed with a defect is refused as runtime_controller_failed",
    () =>
      Effect.gen(function* () {
        // The application's admission fails with a defect: the Start the Run takes in dies.
        const { started } = yield* startedHost({
          ...storingDelivery(),
          authorize: () => Effect.die(new Error("the application broke its contract")),
        });

        expect(started).toMatchObject({
          _tag: "Failure",
          failure: { status: 500, error: "runtime_controller_failed" },
        });
      }),
  );

  it.effect(
    "the media attachment is served for the Run its path names, without surrounding space, and nothing else",
    () =>
      Effect.gen(function* () {
        const { host } = yield* startedHost();

        /** The host's answer to `path`: its status and JSON body. */
        const attach = (path: string, method = "GET") =>
          Effect.flatMap(
            host.attach(new Request(`https://host.test${path}`, { method })),
            (response) =>
              Effect.promise(async () => [response.status, await response.json()] as const),
          );

        // The Run answers a request for its own attachment, here one that is no WebSocket
        // upgrade, and refuses one for another Run.
        const own = [409, { error: "browser_attachment_unavailable" }];

        expect(yield* attach("/_runtime/controllers/run-1/attachment")).toEqual(own);
        expect(yield* attach("/_runtime/controllers/%20run-1%20/attachment")).toEqual(own);
        expect(yield* attach("/_runtime/controllers/other/attachment")).toEqual([
          409,
          { error: "runtime_controller_run_mismatch" },
        ]);
        expect(yield* attach("/_runtime/controllers/%20/attachment")).toEqual([
          400,
          { error: "missing_run_id" },
        ]);
        expect(yield* attach("/_runtime/controllers/run-1/complete", "POST")).toEqual([
          404,
          { error: "not_found" },
        ]);
      }),
  );

  it.effect(
    "a Start reads the provider key its execution declares, by name: without it, empty, or with only another provider's key, it is refused as missing that key, though the driver its entry gives it reads none",
    () =>
      Effect.gen(function* () {
        /** The Start's refusal on a host with these keys, or none when it was accepted. */
        const refusalWith = (options: HostOptions) =>
          Effect.map(startedHost(storingDelivery(), options), ({ started }) =>
            Result.isFailure(started) ? { ...started.failure } : null,
          );

        // Refused before any Run: OpenAI's key, by its name, is what the Runtime lacks.
        const missing = {
          status: 503,
          error: "missing_credentials:OPENAI_API_KEY",
          acceptance: "not_accepted",
        };

        expect(yield* refusalWith({ keys: {} })).toMatchObject(missing);
        expect(yield* refusalWith({ keys: { OPENAI_API_KEY: Redacted.make("") } })).toMatchObject(
          missing,
        );
        expect(
          yield* refusalWith({ keys: { SONIOX_API_KEY: Redacted.make("<other key>") } }),
        ).toMatchObject(missing);
        expect(
          yield* refusalWith({ keys: { OPENAI_API_KEY: Redacted.make("test-key") } }),
        ).toBeNull();
      }),
  );
});

describe("a Start's silence limit", () => {
  /** The limits the Run's `run.started` record names, for a Start with these extra fields. */
  const startedLimits = (start: HostedStartRequest) =>
    Effect.gen(function* () {
      const { host } = yield* startedHost(storingDelivery(), { start });
      const page = yield* host.methods.readDiagnostics(runId, null);
      const opening = page.records.find(({ kind }) => kind === "run.started");

      const { limits } = loose({
        limits: loose({ silenceLimitMs: Schema.NullOr(Schema.Number) }),
      }).pipe(read)(JSON.parse(opening?.payload ?? "null"));

      return { silenceLimitMs: limits.silenceLimitMs };
    });

  it.effect("reaches the Run, which records it with its limits", () =>
    Effect.gen(function* () {
      expect(yield* startedLimits({ ...startBody, silenceLimitMs: 120_000 })).toEqual({
        silenceLimitMs: 120_000,
      });
    }),
  );

  it.effect("is none for a Start that sets none", () =>
    Effect.gen(function* () {
      expect(yield* startedLimits(startBody)).toEqual({ silenceLimitMs: null });
    }),
  );
});
