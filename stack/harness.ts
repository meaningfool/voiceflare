// What the stack's harness tests share: the harness options, requests that decode what they
// read, and a Lab Run on the Cascade stand-ins driven over HTTP as Lab's page drives one
// (src/apps/lab/cascadeClient/labCascadeClient.ts).
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { MakeOptions } from "@alchemy.run/test/Vitest";
import * as Alchemy from "alchemy";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { createInterviewConversationInput } from "../worker/runtime/testing/interviewConversationPreset.ts";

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

/** The Run's state as Runtime's controller reports it, while it reports one. */
export const runState = (runtime: string, runId: string) =>
  request(`${runtime}/_runtime/controllers/${runId}`).pipe(
    Effect.flatMap((answer) => jsonBody(RunState)(answer.body)),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );

const LabRun = Schema.Struct({
  endReason: Schema.NullOr(Schema.String),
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

/** A Start's connection input, as Lab's page sends it: Cascade's carries no field. */
type ConnectionInput = Readonly<Record<string, boolean>>;

/**
 * Starts a Cascade Run through Lab on the stand-ins, as the page starts one, with the connection
 * input given: the page's own, an empty object, by default. Answers Lab's answer and its Run.
 */
export const startLabRun = (lab: string, connectionInput: ConnectionInput = {}) =>
  Effect.gen(function* () {
    const attemptId = crypto.randomUUID();

    const started = yield* postJson(`${lab}/_api/runtime/runs`, {
      attemptId,
      profile: "cascade-media-v1",
      connection: { exchangeId: attemptId, input: connectionInput },
      selection: {
        conversation: { id: "original-interview", version: 1 },
        execution: { id: "cascade", version: 1 },
      },
      agentInput: createInterviewConversationInput("<interview instructions>"),
      executionSettings: {
        speechInput: { provider: "soniox" },
        languageModel: { provider: "cerebras" },
        speechOutput: { provider: "soniox" },
      },
    });

    return { started, runId: started.headers.get("X-Lab-Run-Id") ?? "" };
  });

/**
 * Starts a Cascade Run through Lab, attaches its media and reports it ready, as the page does,
 * then waits for Runtime to report it live. The stand-ins call no provider. The media
 * attachment stays open for the enclosing scope.
 */
export const goLive = (urls: Urls) =>
  Effect.gen(function* () {
    const { started, runId } = yield* startLabRun(urls.lab);

    const media = yield* Effect.acquireRelease(
      Effect.promise(() =>
        openSocket(`${urls.lab.replace(/^http/, "ws")}/_api/runtime/runs/${runId}/media`),
      ),
      (socket) => Effect.sync(() => socket?.close()),
    );

    yield* postJson(`${urls.lab}/_api/runtime/runs/${runId}/media-ready`, { runId });
    const state = yield* until(runState(urls.runtime, runId), (run) => run?.phase === "live");

    return { started, runId, mediaOpened: media !== null, phase: state?.phase };
  });

/** The page's media attachment: a WebSocket held open, or `null` when it does not open. */
const openSocket = (url: string) =>
  new Promise<WebSocket | null>((resolve) => {
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => resolve(socket), { once: true });
    socket.addEventListener("error", () => resolve(null), { once: true });
  });
