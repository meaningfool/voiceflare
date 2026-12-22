// What the stack's harness tests share: the harness options, the shared stage's URLs, requests that
// decode what they read, and a Lab Run on Realtime driven over HTTP as Lab's page drives one
// (src/apps/lab/realtimeClient/realtimeSignaling.ts), on the Realtime stand-in at OpenAI's edge
// that the harness's Runtime is built with (stack/harness.setup.ts).
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { MakeOptions } from "@alchemy.run/test/Vitest";
import * as Alchemy from "alchemy";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { inject } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import { createProviderLedInput } from "../worker/runtime/testing/providerLedSamples.ts";
import { attachmentProtocols } from "../worker/shared/contracts/runtimeConnection.ts";

/** Local mode, local state, and a sidecar that inherits no credential (stack/harness.setup.ts). */
export const harnessOptions = (stage: string): MakeOptions => ({
  providers: Cloudflare.providers(),
  state: Alchemy.localState(),
  dev: true,
  stage,
  sidecar: { omitEnv: ["CLOUDFLARE_", "CF_"] },
});

/** The local URLs the stack's local stage outputs. */
export const Urls = Schema.Struct({ runtime: Schema.String, lab: Schema.String });

export type Urls = typeof Urls.Type;

export const decodeUrls = Schema.decodeUnknownEffect(Urls);

/**
 * The stage the steady-state harness tests share: the global setup starts it once per run, before
 * any of their files, and destroys it after the last (stack/harness.globalSetup.ts).
 */
export const sharedStage = "harness-shared";

declare module "vitest" {
  export interface ProvidedContext {
    /** The shared stage's local URLs, as its deploy outputs them. */
    sharedStageUrls: unknown;
  }
}

/**
 * The shared stage's local URLs, which the global setup provides. Its tests run alongside each
 * other's, on the same Workers, each on Runs of its own, by their run ids.
 */
export const sharedStageUrls = Effect.suspend(() => decodeUrls(inject("sharedStageUrls")));

/** A test on the shared stage: its body, an Effect, runs live, on the real clock. */
export const test = <E>(name: string, body: Effect.Effect<void, E>, timeout?: number) =>
  it.live(name, () => body, timeout);

export type Answer = Readonly<{ status: number; headers: Headers; body: string }>;

/** One request, never following a redirect. */
export const request = (url: string, init?: RequestInit, timeoutMs = 15_000) =>
  Effect.promise(async (): Promise<Answer> => {
    const response = await fetch(url, {
      redirect: "manual",
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });

    return { status: response.status, headers: response.headers, body: await response.text() };
  });

export const postJson = <Body extends object>(url: string, body: Body) =>
  request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

/** A JSON body decoded with `schema`. */
export const jsonBody = <S extends Schema.Constraint>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

/** Reads `read` until `accept` holds, at most `within`; returns the last value read. */
export const until = <A>(
  read: Effect.Effect<A>,
  accept: (value: A) => boolean,
  within: Duration.Input = "20 seconds",
) =>
  read.pipe(
    Effect.repeat({
      until: accept,
      schedule: Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: within })),
    }),
  );

const RunState = Schema.Struct({
  phase: Schema.String,
  completion: Schema.optional(Schema.Struct({ endReason: Schema.String })),
});

const RuntimeRefusal = Schema.Struct({ error: Schema.String });

/**
 * The Run's state as Runtime's controller reports it, or `undefined` while Runtime has no such Run
 * (`runtime_controller_not_started`). Any other answer, or a body that does not decode, fails the
 * test, so that a failed read never passes for an absent Run.
 */
export const runState = (runtime: string, runId: string) =>
  Effect.gen(function* () {
    const answer = yield* request(`${runtime}/_runtime/controllers/${runId}`);

    if (answer.status === 200) return yield* jsonBody(RunState)(answer.body);
    const refused = yield* jsonBody(RuntimeRefusal)(answer.body);

    if (answer.status === 404 && refused.error === "runtime_controller_not_started")
      return undefined;

    return yield* Effect.die(
      new Error(`Runtime answered ${answer.status} ${refused.error} to Run ${runId}'s state`),
    );
  }).pipe(Effect.orDie);

const LabRun = Schema.Struct({
  endReason: Schema.NullOr(Schema.String),
  executionModel: Schema.optional(Schema.String),
  maxOutputTokens: Schema.optional(Schema.Union([Schema.Literal("inf"), Schema.Number])),
  terminalResult: Schema.optional(
    Schema.Struct({ outcome: Schema.String, reason: Schema.optional(Schema.String) }),
  ),
});

/** The Run as Lab stores it, once Lab has it. */
export const labRun = (lab: string, runId: string) =>
  request(`${lab}/_api/runs/${runId}`).pipe(
    Effect.flatMap((answer) => jsonBody(LabRun)(answer.body)),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );

/**
 * A session description offer, as the page's peer connection makes one. The Realtime stand-in
 * answers any offer Runtime accepts, and opens no media.
 */
const sdpOffer =
  "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

/**
 * An offer the Realtime stand-in creates a call for and opens its side connection late, by its
 * session name (`lateSideConnectionSession` in
 * worker/providers/openaiRealtime/testing/standInDriver.ts): Runtime accepts the Start, and with
 * no media ready the Run stays starting until seconds after Lab's startup deadline.
 */
export const sdpOfferLateSideConnection =
  "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=stand-in-side-connection-late\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

/** A Start's connection input, as Lab's page sends it: Realtime's carries the page's offer. */
type ConnectionInput = Readonly<Record<string, string>>;

/**
 * Realtime's settings, every one, as an application names them: the catalog's recommended ones
 * (`/_runtime/conversation-selections`), since Runtime picks none on a Start's behalf.
 */
const realtimeSettings = {
  model: "gpt-realtime-2.1",
  reasoningEffort: "low",
  voice: "marin",
  speed: 1,
  inputNoiseReduction: "far_field",
  semanticVadEagerness: "low",
  maxOutputTokens: 700,
  truncation: "auto",
};

/**
 * Starts a Realtime Run through Lab, as the page starts one, with the connection input given: the
 * page's offer by default. Answers Lab's answer and its Run.
 */
export const startLabRun = (lab: string, connectionInput: ConnectionInput = { sdp: sdpOffer }) =>
  Effect.gen(function* () {
    const attemptId = crypto.randomUUID();

    const started = yield* postJson(`${lab}/_api/runtime/runs`, {
      attemptId,
      profile: "realtime-v1",
      connection: { exchangeId: attemptId, input: connectionInput },
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "realtime", version: 1 },
      },
      agentInput: createProviderLedInput("<agent instructions>"),
      executionSettings: realtimeSettings,
      language: "en",
    });

    return { started, runId: started.headers.get("X-Lab-Run-Id") ?? "" };
  });

/**
 * Starts a Realtime Run through Lab and reports its media ready, as the page does once its call
 * connected, then waits for Runtime to report it live. The stand-in at OpenAI's edge creates the
 * call and opens its side connection without a key, and calls no provider.
 */
export const goLive = (urls: Urls) =>
  Effect.gen(function* () {
    const { started, runId } = yield* startLabRun(urls.lab);

    yield* postJson(`${urls.lab}/_api/runtime/runs/${runId}/media-ready`, { runId });
    const state = yield* until(runState(urls.runtime, runId), (run) => run?.phase === "live");

    return { started, runId, phase: state?.phase };
  });

/**
 * Cascade's settings, every one, as Lab's panel sends them, none at its recommended value but the
 * models Cascade has one of.
 */
export const cascadeSettings = {
  speechInput: {
    provider: "soniox",
    model: "stt-rt-v6",
    endpointSensitivity: 0.1,
    maxEndpointDelayMs: 2_000,
    endpointLatencyAdjustmentLevel: 1,
  },
  languageModel: { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "low" },
  speechOutput: { provider: "soniox", model: "tts-rt-v2", voice: "Manon" },
};

/**
 * Starts a Cascade Run through Lab over `ws-media-v1`, as the page starts one, with the agent's
 * instructions and the choices given: Cascade's settings in French by default.
 */
export const startCascadeRun = (
  lab: string,
  instructions = "<agent instructions>",
  choices: Readonly<{ executionSettings?: object; language?: string }> = {
    executionSettings: cascadeSettings,
    language: "FR",
  },
) =>
  Effect.gen(function* () {
    const attemptId = crypto.randomUUID();

    const started = yield* postJson(`${lab}/_api/runtime/runs`, {
      attemptId,
      profile: "ws-media-v1",
      connection: { exchangeId: attemptId },
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "cascade", version: 1 },
      },
      agentInput: {
        contract: "provider-led-input/v1",
        instructions,
        finishToolDescription: "<finish>",
        durationMs: 60_000,
        farewell: "Thank you, goodbye.",
      },
      ...choices,
    });

    return { started, runId: started.headers.get("X-Lab-Run-Id") ?? "" };
  });

/** What the page's attachment heard, in order: control messages as text, audio frames by size. */
export type Heard = {
  messages: { data: string | number; at: number }[];
  closed: boolean;
};

const StartedOverWsMedia = Schema.Struct({
  reply: Schema.Struct({ attachmentToken: Schema.String }),
});

/** The attachment token a `ws-media-v1` Start's answer gives the page. */
export const attachmentTokenOf = (started: Answer) =>
  jsonBody(StartedOverWsMedia)(started.body).pipe(
    Effect.map(({ reply }) => reply.attachmentToken),
    Effect.orDie,
  );

/** A Run's media WebSocket through Lab, as the page opens it. */
export const labMediaUrl = (lab: string, runId: string) =>
  `${lab.replace(/^http/u, "ws")}/_api/runtime/runs/${runId}/media`;

/**
 * Opens the page's media WebSocket through Lab with the Run's attachment token, as the page does,
 * and sends a 20 ms frame of silent 16 kHz PCM every 20 ms while it is open, as the page's
 * microphone does.
 */
export const attachMedia = (lab: string, runId: string, attachmentToken: string) =>
  Effect.promise(
    () =>
      new Promise<Heard>((resolve, reject) => {
        const heard: Heard = { messages: [], closed: false };
        const socket = new WebSocket(labMediaUrl(lab, runId), [
          ...attachmentProtocols(attachmentToken),
        ]);
        let microphone: ReturnType<typeof setInterval> | null = null;
        socket.binaryType = "arraybuffer";
        socket.addEventListener("open", () => {
          microphone = setInterval(() => {
            if (socket.readyState === WebSocket.OPEN) socket.send(new ArrayBuffer(640));
          }, 20);
          resolve(heard);
        });
        socket.addEventListener("error", () => reject(new Error("media attachment failed")));
        socket.addEventListener("message", (event) => {
          const data: unknown = event.data;
          heard.messages.push({
            data:
              typeof data === "string" ? data : data instanceof ArrayBuffer ? data.byteLength : -1,
            at: performance.now(),
          });
        });
        socket.addEventListener("close", () => {
          heard.closed = true;

          if (microphone !== null) clearInterval(microphone);
        });
      }),
  );

/**
 * Starts a Cascade Run through Lab, attaches its media and reports it ready, as the page does,
 * then waits for Runtime to report it live. The stand-in at Cascade's providers' edge needs no
 * key, and calls no provider.
 */
export const goLiveOnCascade = (urls: Urls) =>
  Effect.gen(function* () {
    const { started, runId } = yield* startCascadeRun(urls.lab);
    const heard = yield* attachMedia(urls.lab, runId, yield* attachmentTokenOf(started));

    yield* postJson(`${urls.lab}/_api/runtime/runs/${runId}/media-ready`, { runId });
    const state = yield* until(runState(urls.runtime, runId), (run) => run?.phase === "live");

    return { started, runId, heard, phase: state?.phase };
  });

/**
 * An upgrade of `url` offering `protocols`, from `origin` when given: 101 and the subprotocol it
 * selected, its socket closed at once, or the status that refused it.
 */
export const upgradeAnswer = (url: string, protocols: readonly string[], origin?: string) =>
  Effect.promise(
    () =>
      new Promise<Readonly<{ status: number; protocol: string | null }>>((resolve, reject) => {
        const socket = new NodeWebSocket(url, [...protocols], {
          headers: origin === undefined ? {} : { Origin: origin },
        });
        socket.once("open", () => {
          resolve({ status: 101, protocol: socket.protocol });
          socket.close();
        });
        socket.once("unexpected-response", (_request, refused) => {
          resolve({ status: refused.statusCode ?? 0, protocol: null });
          refused.resume();
        });
        socket.once("error", reject);
      }),
  );

/** Runtime's records of a Run, each payload as JSON text. */
const Diagnostics = Schema.Struct({
  records: Schema.Array(Schema.Struct({ kind: Schema.String, payload: Schema.String })),
});

/** Runtime's records of the Run, by kind, each payload decoded as JSON. */
export const records = (runtime: string, runId: string) =>
  Effect.gen(function* () {
    const read = yield* request(`${runtime}/_runtime/controllers/${runId}/diagnostics`);
    const { records: all } = yield* jsonBody(Diagnostics)(read.body);

    return yield* Effect.forEach(all, ({ kind, payload }) =>
      Effect.map(jsonBody(Schema.Json)(payload), (decoded) => ({ kind, payload: decoded })),
    );
  }).pipe(Effect.orDie);

/** The control messages' types, in order. */
export const controls = (heard: Heard) =>
  heard.messages.flatMap(({ data }) =>
    typeof data === "string" ? [/"type":"([^"]+)"/u.exec(data)?.[1] ?? data] : [],
  );
