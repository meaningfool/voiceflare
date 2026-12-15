// What the stack's harness tests share: the harness options, requests that decode what they
// read, and a Lab Run on Realtime driven over HTTP as Lab's page drives one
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
import { createProviderLedInput } from "../worker/runtime/testing/providerLedSamples.ts";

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
const sdpOffer = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";

/**
 * An offer the Realtime stand-in creates a call for and opens its side connection late, by its
 * session name (`lateSideConnectionSession` in
 * worker/providers/openaiRealtime/testing/standInDriver.ts): Runtime accepts the Start, and with
 * no media ready the Run stays starting until seconds after Lab's startup deadline.
 */
export const sdpOfferLateSideConnection =
  "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=stand-in-side-connection-late\r\nt=0 0\r\n";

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
