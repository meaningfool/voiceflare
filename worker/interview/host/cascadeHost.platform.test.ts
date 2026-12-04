/**
 * Cascade on the host on workerd (Alchemy's local runtime), reached through Runtime's real methods
 * over the Run controller's typed RPC stub, which the test calls over Runtime's former routes
 * (`worker/runtime/testing/localRuntime.ts`), with the host bound as the Run's controller. The
 * browser's media attachment is real: the test process plays the Lab page over package 7's media
 * contract, speaking into each listening opportunity it is offered. Only the providers are package
 * 7's controlled stand-ins (`worker/providers/cascade/testing/standIns.ts`), scripted by the Run's
 * name; they record each model request, each text given to synthesis and each piece of work
 * cancelled. A Run named for it replaces one of them with a controlled double: stand-ins reporting
 * usage under the other providers a Run may choose, a model whose provider refuses, or package 7's
 * real Gradium STT adapter over a controlled Gradium network, built with the Run's own settings.
 * Time is the test's: the Worker's clock reads a value the test sets, and the test fires the alarm
 * when it moves the clock past a deadline. The application's receivers are a stand-in at the
 * delivery transport that stores what it gets.
 */
import { Schema } from "effect";
import {
  PlatformSocket,
  startPlatform,
  type Platform,
} from "../../shared/testing/localPlatform.ts";
import { read, loose } from "../../shared/testing/schemaReads.ts";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cascadeDiagnostics } from "../../providers/cascade/diagnostics.ts";
import type { CascadeExecutionSettings } from "../../providers/cascade/settings.ts";
import { standInRunProviders } from "../../providers/cascade/testing/cascadeRunClient.ts";
import type { StandInResponse } from "../../providers/cascade/testing/standIns.ts";
import { createInterviewConversationInput } from "../../runtime/testing/interviewConversationPreset.ts";
import {
  runtimeToolCallPayloadSchema,
  runtimeToolCallRecordType,
} from "../../runtime/toolCallRecord.ts";
import {
  sampleClosingSentence,
  sampleGoodbyeInput,
  sampleQuestionPrompts,
  sampleQuestionsInput,
} from "../../runtime/testing/sampleInterviews.ts";
import {
  cascadeMediaInputFormat,
  cascadeMediaOutputFormat,
  decodeCascadeMediaServerMessage,
} from "../../shared/contracts/cascadeMedia.ts";
import { runtimeUsageAggregateSchema } from "../../shared/contracts/runtimeTerminalResult.ts";
import { platformBuildOptions } from "../../shared/testing/platformBuild.ts";
import { createRuntimeTranscriptSnapshot } from "../../shared/runtimeTranscriptSnapshot.ts";

/** A Run's usage in package 7's format, which refuses a field it does not name. */
const decodeRuntimeUsage = Schema.decodeUnknownSync(runtimeUsageAggregateSchema, {
  onExcessProperty: "error",
});

let platform: Platform;
let script: string;
let persistence: string;

/** The test's clock: far from the real one, so no alarm fires unless the test fires it. */
const clockStart = Date.UTC(2040, 0, 1);

/** The one answer the speech-input stand-in recognizes: a second of speech. */
const answer = { text: "The talks were clear.", durationSeconds: 1 };

const finishCall = { name: "finish_interview", arguments: "{}" };
const nextQuestionCall = { name: "next_question", arguments: "{}" };

/** Each scripted Run's model replies by a part of its name, one per request; the last repeats. */
const scripts = {
  finish: [{ text: ["Hello."] }, { text: ["Goodbye for now."], toolCalls: [finishCall] }],
  hold: [{ text: ["Hello."] }, { text: ["Let me think"], hold: true }],
  // The reply to the answer never starts to answer.
  stall: [{ text: ["Hello."] }, { text: [], hold: true }],
  // Under the Gate's options: question 1, then question 2; question 1's answer is supplied.
  gated: [{ text: ["What worked well?"] }, { text: ["What could improve?"] }],
  questions: [
    { text: ["What worked well?"] },
    { text: ["Thank you."], toolCalls: [nextQuestionCall] },
    { text: ["What could improve?"] },
  ],
  default: [{ text: ["Hello", " there."] }, { text: ["Thank you."] }],
} satisfies Readonly<Record<string, readonly StandInResponse[]>>;

function createPlatform() {
  return startPlatform({
    persist: persistence,
    workers: [
      {
        name: "runtime",
        modules: [{ name: "runtime.js", type: "ESModule", content: script }],
        compatibilityDate: "2026-06-05",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: { INTERVIEW_RUNTIME_CONTROLLER: "TestHost" },
        // Soniox's and Cerebras's credentials, for the Runs that read them from the environment.
        bindings: {
          TEST_CLOCK_START: clockStart,
          // The suite runs once more with the diagnostic log switched off (`vite.config.ts`).
          TEST_DIAGNOSTIC_LOG: process.env.EVENTPULSE_TEST_DIAGNOSTIC_LOG ?? "on",
          SONIOX_API_KEY: "soniox-test-key",
          CEREBRAS_API_KEY: "cerebras-test-key",
        },
      },
    ],
  });
}

beforeAll(async () => {
  persistence = await mkdtemp(join(tmpdir(), "interview-cascade-host-"));

  const bundle = await build({
    ...platformBuildOptions,
    stdin: {
      contents: `
        import { Context, Effect, Layer } from "effect";
        import { InterviewHost } from "./worker/runtime/testing/platformHost.ts";
        import { hostLayer } from "./worker/interview/host/hostLayer.ts";
        import { HostCatalog, HostDelivery, HostGate } from "./worker/interview/host/services.ts";
        import { HostCascadeProviders, hostedCascade } from "./worker/interview/host/cascadeHost.ts";
        import { declareRuntime } from "./worker/interview/host/declaration.ts";
        import { hostedRealtime } from "./worker/interview/host/realtimeHost.ts";
        import { HostTaskKinds } from "./worker/interview/host/tasks.ts";
        import { gateLayer } from "./worker/interview/host/gate.ts";
        import { RunDiagnosticLog } from "./worker/interview/host/diagnosticLog.ts";
        import { startFromCatalog } from "./worker/interview/catalog.ts";
        import { startRun } from "./worker/interview/run/start.ts";
        import { heldCheckDesign } from "./worker/interview/designs/api/exampleDesigns.testing.ts";
        import { fullRuntime } from "./worker/runtime.local.ts";
        import { localRuntime } from "./worker/runtime/testing/localRuntime.ts";
        import { storingDelivery } from "./worker/runtime/testing/storingDelivery.ts";
        import { Stream } from "effect";
        import { CascadeLanguageModel, CascadeSpeechOutput, LanguageModelFailed } from "./worker/providers/cascade/adapters.ts";
        import { gradiumSpeechInputProvider } from "./worker/providers/cascade/gradiumSpeechInput.ts";
        import { CascadeProviderSettings } from "./worker/providers/cascade/settings.ts";
        import { cascadeStandIns } from "./worker/providers/cascade/testing/standIns.ts";

        let clockAt = null;
        const realNow = Date.now.bind(Date);
        Date.now = () => clockAt ?? realNow();
        const scripts = ${JSON.stringify(scripts)};
        const evidence = new Map();
        const of = (name) => {
          if (!evidence.has(name)) evidence.set(name, { requests: [], synthesized: [], cancelled: [], tasks: [], deliveries: [], gradium: [], recorded: [] });
          return evidence.get(name);
        };
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

        // Gradium STT's network, controlled: each recognition connection answers its setup, and
        // once a second of the participant's audio has reached it, sends the answer's words one
        // message each, as Gradium does, then a step every 20 ms with these inactivity
        // probabilities at the 2 s horizon. It answers each flush, recording the steps sent
        // before it. The adapter applies the turn rule; the double never ends a turn itself.
        const gradiumSteps = [0.9, 0.55, 0.9, 0.9, 0.9, 0.9];
        const gradiumNetwork = (runEvidence) => async (url, init) => {
          const pair = new WebSocketPair();
          const [client, server] = [pair[0], pair[1]];
          server.accept();
          const connection = { url, apiKey: init.headers["x-api-key"], setup: null, steps: 0, flushes: [] };
          runEvidence.gradium.push(connection);
          let audio = 0;
          let chain = Promise.resolve();
          const send = (message) => { try { server.send(JSON.stringify(message)); } catch {} };
          const handle = async (message) => {
            if (message.type === "setup") { connection.setup = message.json_config; send({ type: "ready" }); return; }
            if (message.type === "flush") { send({ type: "flushed", flush_id: message.flush_id }); return; }
            if (message.type !== "audio" || ++audio !== 10) return;
            for (const text of ${JSON.stringify(answer.text.split(" "))}) send({ type: "text", text });
            for (const probability of gradiumSteps) {
              connection.steps += 1;
              send({ type: "step", vad: [0.5, 1, 2, 3].map((horizon_s) => ({ horizon_s, inactivity_prob: horizon_s === 2 ? probability : 0 })) });
              await pause(20);
            }
          };
          server.addEventListener("message", (event) => {
            const message = JSON.parse(event.data);
            // A flush is recorded as it arrives, with the steps sent before it.
            if (message.type === "flush") connection.flushes.push({ flushId: message.flush_id, stepsBefore: connection.steps });
            chain = chain.then(() => handle(message));
          });
          return new Response(null, { status: 101, webSocket: client });
        };

        export class TestHost extends InterviewHost {
          constructor(ctx, env) {
            clockAt ??= env.TEST_CLOCK_START;
            super(ctx, env);
            this.probe = ctx;
          }
          layer(ctx, env) {
            const name = ctx.id.name;
            const runEvidence = of(name);
            const script = Object.entries(scripts).find(([part]) => name.includes(part))?.[1] ?? scripts.default;
            const standIns = cascadeStandIns({
              responses: script,
              textIntervalMs: 1,
              frameIntervalMs: 1,
              utterances: [${JSON.stringify(answer)}],
              onRequest: (request) => runEvidence.requests.push(request),
              onSynthesis: (text) => runEvidence.synthesized.push(text),
              onCancel: (work) => runEvidence.cancelled.push(work),
            });
            // A stand-in reporting its usage under another provider's name.
            const relabelled = (service, provider) => Layer.effect(service, Effect.gen(function* () {
              const standIn = yield* service;
              return { ...standIn, usage: { ...standIn.usage, provider } };
            })).pipe(Layer.provide(standIns));
            const providers =
              // A Run named for it has its speech output report under a provider Cascade does not declare.
              name.includes("undeclared")
                ? Layer.merge(standIns, relabelled(CascadeSpeechOutput, "elsewhere"))
                // Or, chosen at its Start, as OpenAI Responses and Gradium TTS.
                : name.includes("chosen-usage")
                  ? Layer.mergeAll(standIns, relabelled(CascadeLanguageModel, "openai"), relabelled(CascadeSpeechOutput, "gradium"))
                  // Or Gradium STT hears the participant over its controlled network, with the
                  // settings the Run's Start chose for it.
                  : name.includes("gradium")
                    ? Layer.merge(standIns, Layer.unwrap(Effect.gen(function* () {
                        const settings = yield* CascadeProviderSettings;
                        return gradiumSpeechInputProvider.adapter({ apiKey: "gradium-test-key", transport: gradiumNetwork(runEvidence) }, settings.speechInput);
                      })))
                    // Or the model's provider refuses an attempt, retries it, then fails with the refusal.
                    : name.includes("refusal")
                      ? Layer.merge(standIns, Layer.succeed(CascadeLanguageModel, CascadeLanguageModel.of({
                          usage: { provider: "cerebras" },
                          respond: () => Stream.concat(
                            Stream.make({ kind: "retry", refusal: "queue_exceeded", attempt: 1, waitMs: 500 }),
                            Stream.fail(new LanguageModelFailed({ code: "cerebras_http_429", refusal: { reason: "queue_exceeded", attempts: 2 } })),
                          ),
                        })))
                      : standIns;
            // A Run named for it reads Cascade's credentials from the Worker's environment.
            const cascadeProviders = name.includes("environment")
              ? undefined
              : Layer.succeed(HostCascadeProviders, name.includes("nokeys")
                ? { providers: null, missing: () => ["SONIOX_API_KEY"] }
                : { providers, missing: () => [] });
            // The application admits every Run and stores what it gets.
            const delivery = Layer.succeed(HostDelivery, storingDelivery((callback, delivered) => {
              if (callback !== "reportReadiness") runEvidence.deliveries.push({ callback, body: delivered });
            }));
            const catalog = Layer.succeed(HostCatalog, {
              start: (execution, contract, input, now) =>
                contract === "held-check-input/v1"
                  ? startRun({ design: heldCheckDesign, execution, input, now })
                  : startFromCatalog(execution, contract, input, now),
            });
            // Each completeness check waits for the test process to settle it.
            const tasks = Layer.succeed(HostTaskKinds, new Map([["completeness", {
              maxDurationMs: 60_000,
              run: (input) => Effect.callback((resume) => {
                runEvidence.tasks.push({ input, resume, state: "running" });
              }),
            }]]));
            // A Run named for it runs under the voice Gate's test options, as a local build selects them.
            const gate = name.includes("gated") ? gateLayer({ noTools: true, suppliedNextQuestion: true }) : HostGate.none;
            const executions = [hostedRealtime, hostedCascade(cascadeProviders === undefined ? {} : { providers: cascadeProviders })];
            const runtime = declareRuntime({ "original-interview": executions, "goodbye-interview": executions, "questions-interview": executions });
            // The test keeps each record the Run recorded, as the log was given it, on or off.
            const log = env.TEST_DIAGNOSTIC_LOG === "off" ? RunDiagnosticLog.off : RunDiagnosticLog.layer;
            const diagnosticLog = Layer.effectContext(Effect.gen(function* () {
              const built = yield* Layer.build(log);
              const real = Context.get(built, RunDiagnosticLog);
              return Context.add(built, RunDiagnosticLog, RunDiagnosticLog.of({
                ...real,
                record(entry) {
                  runEvidence.recorded.push(entry);
                  real.record(entry);
                },
              }));
            }));
            return hostLayer(ctx, env, runtime, { delivery, catalog, tasks, gate, diagnosticLog });
          }
          async fetch(request) {
            const url = new URL(request.url);
            const runEvidence = of(this.probe.id.name);
            switch (url.pathname) {
              case "/probe/evidence":
                return Response.json({
                  requests: runEvidence.requests.map(({ instructions, tools, toolChoice, history }) => ({ instructions, tools: tools.map((tool) => tool.name), toolChoice, history })),
                  synthesized: runEvidence.synthesized,
                  cancelled: runEvidence.cancelled,
                  tasks: runEvidence.tasks.map(({ input, state }) => ({ input, state })),
                  deliveries: runEvidence.deliveries,
                  gradium: runEvidence.gradium,
                  recorded: runEvidence.recorded,
                });
              case "/probe/clock":
                clockAt = Number(url.searchParams.get("at"));
                return Response.json({ ok: true });
              case "/probe/alarm":
                await this.alarm();
                return Response.json({ ok: true });
              case "/probe/task": {
                const task = runEvidence.tasks[Number(url.searchParams.get("index"))];
                if (task?.state !== "running") return Response.json({ settled: false });
                task.state = "settled";
                task.resume(Effect.succeed(url.searchParams.get("result")));
                return Response.json({ settled: true });
              }
              default:
                return super.fetch(request);
            }
          }
        }

        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            if (url.pathname.startsWith("/probe/"))
              return env.INTERVIEW_RUNTIME_CONTROLLER.getByName(url.searchParams.get("run")).fetch(request);
            return localRuntime(fullRuntime, env).fetch(request);
          },
        };`,
      resolveDir: process.cwd(),
    },
  });

  script = bundle.outputFiles[0]?.text ?? "";
  // workerd starts here, within setup's time, not within the first test's.
  platform = await createPlatform();
}, 60_000);

afterAll(async () => {
  await platform?.dispose();

  if (persistence !== undefined) await rm(persistence, { recursive: true, force: true });
});

let now = clockStart;

/** The media attachments the test process opened, closed after each test. */
const openSockets: PlatformSocket[] = [];

afterEach(() => {
  now += 3_600_000;

  for (const socket of openSockets.splice(0))
    if (socket.readyState === PlatformSocket.READY_STATE_OPEN) socket.close();
});

type Selection = Readonly<{
  conversation: Readonly<{ id: string; version: number }>;
  execution: Readonly<{ id: string; version: number }>;
}>;

const selectionOf = (conversation: string): Selection => ({
  conversation: { id: conversation, version: 1 },
  execution: { id: "cascade", version: 1 },
});

const original = selectionOf("original-interview");
const goodbye = selectionOf("goodbye-interview");
const questions = selectionOf("questions-interview");

const heldCheck: Selection = {
  conversation: { id: "held-check", version: 1 },
  execution: { id: "cascade", version: 1 },
};

/** Instructions no model receives: the stand-ins answer from the Run's script. */
const originalInput = (durationMs = 300_000) =>
  createInterviewConversationInput("<interview instructions>", "<finish description>", durationMs);

const heldCheckInput = {
  steps: ["<held step>"],
  toolDescription: "<tool description>",
  noteHeading: "<notes>",
  fallbackMs: 30_000,
  timeLimitMs: 300_000,
  closingAllowanceMs: 10_000,
};

const controller = (runId: string, operation = "") =>
  `https://runtime.test/_runtime/controllers/${runId}${operation === "" ? "" : `/${operation}`}`;

async function post<Body>(runId: string, operation: string, body: Body) {
  return platform.dispatchFetch(controller(runId, operation), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Runtime-Application": "lab" },
    body: JSON.stringify(body),
  });
}

async function probe(runId: string, path: string) {
  return platform.dispatchFetch(
    `https://runtime.test/probe/${path}${path.includes("?") ? "&" : "?"}run=${runId}`,
  );
}

const evidenceSchema = Schema.Struct({
  requests: Schema.Array(
    Schema.Struct({
      instructions: Schema.Unknown,
      tools: Schema.Array(Schema.String),
      toolChoice: Schema.Unknown,
      history: Schema.Array(Schema.Struct({ role: Schema.String, text: Schema.String })),
    }),
  ),
  synthesized: Schema.Array(Schema.String),
  cancelled: Schema.Array(Schema.String),
  tasks: Schema.Array(Schema.Struct({ input: Schema.Unknown, state: Schema.String })),
  deliveries: Schema.Array(
    Schema.Struct({ callback: Schema.String, body: Schema.Record(Schema.String, Schema.Unknown) }),
  ),
  gradium: Schema.Array(
    Schema.Struct({
      apiKey: Schema.String,
      setup: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.NullOr),
      flushes: Schema.Array(Schema.Struct({ flushId: Schema.Number, stepsBefore: Schema.Number })),
    }),
  ),
  /** Each record the Run recorded, as the log was given it. */
  recorded: Schema.Array(Schema.Struct({ kind: Schema.String, payload: Schema.String })),
});

async function evidence(runId: string) {
  return evidenceSchema.pipe(read)(await (await probe(runId, "evidence")).json());
}

/** A Start's answer, with the settings its diagnostics report it runs with. */
const decodeStartAnswer = Schema.decodeUnknownSync(
  Schema.Struct({
    diagnostics: Schema.Struct({ settingsSummary: Schema.Record(Schema.String, Schema.Json) }),
  }),
);

async function setClock(runId: string, at: number) {
  now = at;
  await probe(runId, `clock?at=${String(at)}`);
}

/** Moves the clock and fires the alarm, as the platform would at that time. */
async function advance(runId: string, ms: number) {
  await setClock(runId, now + ms);
  await probe(runId, "alarm");
}

async function state(runId: string) {
  return loose({
    phase: Schema.String,
    completion: loose({ endReason: Schema.String, warnings: Schema.Array(Schema.String) }).pipe(
      Schema.optional,
    ),
  }).pipe(read)(await (await platform.dispatchFetch(controller(runId))).json());
}

function startBody<Input>(runId: string, selection: Selection, agentInput: Input) {
  return {
    runId,
    profile: "cascade-media-v1",
    selection,
    connection: { exchangeId: `exchange-${runId}`, input: {} },
    execution: { agentInput },
    // A Cascade Start names each component's provider (#1198); the stand-ins ignore which.
    executionSettings: standInRunProviders,
    startupExpiresAt: now + 30_000,
    deliveryTarget: { integration: "lab", context: { runId } },
  };
}

type Received = ReturnType<typeof decodeCascadeMediaServerMessage>;

/** The browser's media attachment, keeping each media message it receives, and its close. */
type Media = Readonly<{
  runId: string;
  socket: PlatformSocket;
  received: Received[];
  closed: () => boolean;
}>;

async function attach(runId: string) {
  return platform.dispatchFetch(`${controller(runId, "attachment")}`, {
    headers: { Upgrade: "websocket" },
  });
}

async function attachMedia(runId: string): Promise<Media> {
  const response = await attach(runId);
  const socket = response.webSocket;

  if (socket === null) throw new Error(`attachment refused: ${String(response.status)}`);
  const received: Received[] = [];
  let closed = false;
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") throw new Error("Cascade media messages are text");
    received.push(decodeCascadeMediaServerMessage(JSON.parse(event.data)));
  });
  socket.addEventListener("close", () => {
    closed = true;
  });
  socket.accept();
  openSockets.push(socket);

  return { runId, socket, received, closed: () => closed };
}

/** Some of a Cascade Start's groups, each naming its provider. */
type CascadeGroups = Partial<CascadeExecutionSettings>;

/**
 * Start, with the execution settings given in place of the stand-ins' groups, the browser's media
 * attached and ready: live.
 */
async function goLive<Input>(
  runId: string,
  selection: Selection,
  agentInput: Input,
  executionSettings: CascadeGroups = {},
  start: Readonly<{ interruption?: "allowed" | "not_allowed" }> = {},
) {
  await setClock(runId, now);

  const started = await post(runId, "connection", {
    ...startBody(runId, selection, agentInput),
    executionSettings: { ...standInRunProviders, ...executionSettings },
    ...start,
  });

  expect(started.status).toBe(200);
  const media = await attachMedia(runId);
  await expect.poll(async () => (await state(runId)).phase).toBe("starting");
  await post(runId, "media-ready", { runId });
  await expect.poll(async () => (await state(runId)).phase).toBe("live");

  return { started, media };
}

/** The outputs the browser was offered, each with how it ended, in order. */
function outputs(received: readonly Received[]) {
  return received.flatMap((message) => {
    if (message.type !== "output.started") return [];

    const end = received.find(
      (later) =>
        later.type !== "output.started" &&
        later.type !== "output.audio" &&
        "outputId" in later &&
        later.outputId === message.outputId,
    );

    return [{ outputId: message.outputId, end: end?.type ?? null }];
  });
}

const listenings = (received: readonly Received[]) =>
  received.flatMap((message) => (message.type === "input.listening" ? [message] : []));

/** Waits until the browser has been offered `count` outputs, the last of them ended. */
async function delivered(media: Media, count: number) {
  await expect
    .poll(() => outputs(media.received).map(({ end }) => end), { timeout: 10_000 })
    .toEqual(Array<string>(count).fill("output.ended"));
}

/**
 * The browser plays an output to its end: the clock moves on by the length of the audio it
 * received for it, which every chunk received at the same instant makes Runtime's playback end.
 */
async function playedLocally(media: Media, outputId: string) {
  const bytes = media.received.reduce(
    (total, message) =>
      message.type === "output.audio" && message.outputId === outputId
        ? total + atob(message.audio).length
        : total,
    0,
  );

  const channels = cascadeMediaOutputFormat.channels;
  await advance(
    media.runId,
    Math.ceil((bytes / 2 / channels / cascadeMediaOutputFormat.sampleRate) * 1_000),
  );
}

/** 100 ms of input-format audio: a speech-level tone, or silence. */
function inputChunk(speech: boolean) {
  const samples = cascadeMediaInputFormat.sampleRate / 10;
  const pcm = new Uint8Array(samples * 2);
  const view = new DataView(pcm.buffer);

  if (speech)
    for (let sample = 0; sample < samples; sample += 1)
      view.setInt16(
        sample * 2,
        Math.round(
          Math.sin((2 * Math.PI * 440 * sample) / cascadeMediaInputFormat.sampleRate) * 6_000,
        ),
        true,
      );

  return btoa(String.fromCharCode(...pcm));
}

/**
 * Waits for listening opportunity number `ordinal` and answers in it as the Lab page sends its
 * microphone: a second of speech, then silence that ends the turn.
 */
async function speak(media: Media, ordinal: number, endsTurn = true) {
  await expect.poll(() => listenings(media.received).length, { timeout: 10_000 }).toBe(ordinal);
  const listening = listenings(media.received).at(ordinal - 1);
  const opportunityId = listening?.opportunityId ?? "";
  // As the Lab page does, the browser takes the opportunity once the output it names played.
  const after = listening?.afterOutputId ?? null;

  if (after !== null) await playedLocally(media, after);
  const silence = Array<boolean>(endsTurn ? 8 : 0).fill(false);

  for (const speech of [...Array<boolean>(10).fill(true), ...silence])
    media.socket.send(
      JSON.stringify({ type: "input.audio", opportunityId, audio: inputChunk(speech) }),
    );
}

/** Every diagnostic the Run recorded, in the order recorded, whether the log is on or off. */
async function diagnostics(runId: string) {
  return (await evidence(runId)).recorded.map(({ kind, payload }) => ({
    type: kind,
    payload: Schema.Unknown.pipe(read)(JSON.parse(payload)),
  }));
}

/** Questions' move from question 1 to question 2, as `conversation.transition` names it. */
const movedToQuestion2 = {
  from: { phase: "live", step: "question-1" },
  to: { phase: "live", step: "question-2" },
  questionIndex: 1,
};

/** The Run's `runtime.tool_call_handled` records, each read through its declaration. */
async function toolCallRecords(runId: string) {
  return (await diagnostics(runId))
    .filter(({ type }) => type === runtimeToolCallRecordType)
    .map(({ payload }) => runtimeToolCallPayloadSchema.pipe(read)(payload));
}

/** The package 7 Cascade records of a type, each read through its declaration. */
async function cascadeRecords<Type extends keyof typeof cascadeDiagnostics>(
  runId: string,
  type: Type,
) {
  const declaration = cascadeDiagnostics[type];

  return (await diagnostics(runId))
    .filter((record) => record.type === type)
    .map(({ payload }) => declaration.pipe(read)(payload));
}

/**
 * An Original reply as its turn is delivered: the stand-in model accounts for one output token per
 * piece of text it streamed.
 */
function interviewerTurn(text: string, outputId: string, outputTokens: number) {
  return {
    role: "conversationAgent",
    text,
    step: "interviewing",
    outputId,
    replyId: null,
    cut: false,
    outputTokens,
  } as const;
}

/** The completion the receiver got, once the Run delivered it. */
async function completionOf(runId: string) {
  await expect.poll(async () => (await state(runId)).phase).toBe("ended");
  let body: Readonly<Record<string, unknown>> | undefined;
  await expect
    .poll(async () => {
      body = (await evidence(runId)).deliveries.find(
        ({ callback }) => callback === "completeRun",
      )?.body;

      return body !== undefined;
    })
    .toBe(true);

  return body ?? {};
}

describe("E0 · Cascade · the host on workerd", () => {
  it("E0 · Cascade · a Start with the cascade-media-v1 profile is accepted with the media formats, the browser's audio attaches over /attachment, and the opening is spoken once the Run is live", async () => {
    const runId = "cascade-e0";
    const { started, media } = await goLive(runId, original, originalInput());

    const reply = loose({ diagnostics: loose({ sessionId: Schema.String }) }).pipe(read)(
      await started.json(),
    );

    expect(reply).toMatchObject({
      runId,
      acceptance: "accepted",
      reply: {
        output: { encoding: "pcm_s16le", sampleRate: 24_000, channels: 1 },
        input: { encoding: "pcm_s16le", sampleRate: 16_000, channels: 1 },
      },
    });
    // Start names the session in place of a provider call, as package 7's Cascade start does.
    expect(reply.diagnostics.sessionId).toMatch(/^cascade_/u);
    // A Run accepts one attachment, as package 7's media session does.
    const second = await attach(runId);
    expect({ status: second.status, body: await second.json() }).toEqual({
      status: 409,
      body: { error: "cascade_media_already_attached" },
    });

    await delivered(media, 1);
    const [opening] = outputs(media.received);
    // The opening's request carries the view's instructions and tools; Original asks the model.
    const { requests, synthesized } = await evidence(runId);
    expect(requests).toEqual([
      {
        instructions: { kind: "literal", text: "<interview instructions>" },
        tools: ["finish_interview"],
        toolChoice: "auto",
        history: [],
      },
    ]);
    expect(synthesized).toEqual(["Hello", " there."]);
    // D9: once the opening's end was delivered, one listening opportunity follows it, which the
    // browser takes once the opening has played.
    await expect.poll(() => listenings(media.received).length).toBe(1);
    expect(listenings(media.received)[0]?.afterOutputId).toBe(opening?.outputId);
    const kinds = media.received.map(({ type }) => type);
    expect(kinds.indexOf("input.listening")).toBeGreaterThan(kinds.indexOf("output.ended"));

    // The records the voice tests read keep package 7's names and declarations.
    const outputId = opening?.outputId ?? "";
    const named = { source: "cascade_execution", provider: "cascade" };
    expect(await cascadeRecords(runId, "cascade.output_started")).toEqual([
      { ...named, outputId, says: "reply" },
    ]);
    expect(await cascadeRecords(runId, "cascade.model_usage")).toEqual([
      { ...named, outputId, model: "cascade-stand-in", inputTokens: 1, outputTokens: 2 },
    ]);

    // What the records count is what the browser received: its chunks, its audio, and the text
    // given to synthesis.
    const chunks = media.received.flatMap((message) =>
      message.type === "output.audio" && message.outputId === outputId ? [message.audio] : [],
    );

    const audioBytes = chunks.reduce((bytes, audio) => bytes + atob(audio).length, 0);
    expect(await cascadeRecords(runId, "cascade.output_delivered")).toEqual([
      { ...named, outputId, chunkCount: chunks.length },
    ]);
    expect(await cascadeRecords(runId, "cascade.speech_output_usage")).toEqual([
      {
        ...named,
        outputId,
        characters: "Hello there.".length,
        audioMs: Math.round((audioBytes / 2 / 24_000) * 1_000),
      },
    ]);
    expect(await cascadeRecords(runId, "cascade.listening_opened")).toEqual([
      {
        ...named,
        opportunityId: listenings(media.received)[0]?.opportunityId,
        afterOutputId: outputId,
      },
    ]);
  });
});

describe("D9 · Cascade · listening and the participant's turns through the host", () => {
  it("D9 · X3 · Cascade · a Start allowing interruption keeps listening open while the opening plays, and the participant's speech over it cuts it and is answered", async () => {
    const runId = "cascade-interruptible";

    const { media } = await goLive(
      runId,
      original,
      originalInput(),
      {},
      { interruption: "allowed" },
    );

    // The browser may take the opportunity at once: it follows no output.
    await expect.poll(() => listenings(media.received).length).toBe(1);
    expect(listenings(media.received)[0]?.afterOutputId).toBeNull();
    await delivered(media, 1);
    // Runtime's playback of the opening has not ended when the participant speaks over it.
    await speak(media, 1);
    const [opening] = outputs(media.received);
    // The opening, delivered and still playing, is stopped in the browser.
    await expect
      .poll(() =>
        media.received.some(
          (message) =>
            message.type === "output.cancelled" && message.outputId === opening?.outputId,
        ),
      )
      .toBe(true);
    await expect.poll(() => listenings(media.received).length).toBe(2);
    expect(listenings(media.received)[1]?.afterOutputId).toBeNull();
    expect((await evidence(runId)).requests.map(({ history }) => history)).toEqual([
      [],
      [{ role: "participant", text: "The talks were clear." }],
    ]);
  });

  it("D9 · X7 · D27 · Cascade · an answer in the listening opportunity closes it and the reply follows from the history; the next opportunity opens only after the reply's end was delivered, and the result keeps package 7's text, each turn with Cascade's own ids and each reply with its model's output tokens", async () => {
    const runId = "cascade-turn";
    const { media } = await goLive(runId, original, originalInput());
    await delivered(media, 1);
    await speak(media, 1);
    await delivered(media, 2);
    await expect.poll(() => listenings(media.received).length).toBe(2);

    const [opening, reply] = outputs(media.received);
    const [first, second] = listenings(media.received);

    const kinds = media.received.map((message) =>
      "opportunityId" in message ? `${message.type} ${message.opportunityId}` : message.type,
    );

    // The turn closed the first opportunity before the reply started; the second follows the
    // reply's delivered end.
    expect(kinds.indexOf(`input.closed ${first?.opportunityId ?? ""}`)).toBeLessThan(
      kinds.lastIndexOf("output.started"),
    );
    expect(second?.afterOutputId).toBe(reply?.outputId);
    expect((await evidence(runId)).requests.map(({ history }) => history)).toEqual([
      [],
      [
        { role: "interviewer", text: "Hello there." },
        { role: "participant", text: "The talks were clear." },
      ],
    ]);
    expect(await cascadeRecords(runId, "cascade.turn_admitted")).toEqual([
      {
        source: "cascade_execution",
        provider: "cascade",
        opportunityId: first?.opportunityId,
        itemId: "commit-1",
        characters: 21,
      },
    ]);

    await setClock(runId, now + 5_000);
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    const completion = await completionOf(runId);

    // The transcript is the provider's text as package 7 keeps it, each turn with Cascade's own
    // ids and no OpenAI reply, and each reply with the output tokens the model accounted for: the
    // opening streamed two pieces, the reply one. Each reply's text, then its model's account,
    // changes the turns: 5 revisions.
    const snapshot = await createRuntimeTranscriptSnapshot(5, {
      turns: [
        interviewerTurn("Hello there.", opening?.outputId ?? "", 2),
        {
          role: "participant",
          text: "The talks were clear.",
          step: "interviewing",
          commitId: "commit-1",
          ignored: false,
        },
        interviewerTurn("Thank you.", reply?.outputId ?? "", 1),
      ],
    });

    expect(
      (await evidence(runId)).deliveries
        .filter(({ callback }) => callback === "recordTranscript")
        .at(-1)?.body,
    ).toMatchObject({ snapshot: { transcript: snapshot.transcript } });
    expect(completion).toMatchObject({
      outcome: "completed",
      reason: "participant_stopped",
      transcriptSnapshot: {
        revision: snapshot.revision,
        digest: snapshot.digest,
        turnCount: snapshot.turnCount,
      },
    });
    expect(opening?.outputId).not.toBe(reply?.outputId);
    // The release ends the media session.
    await expect.poll(() => media.closed()).toBe(true);
  });

  it("E4 · Cascade · a held step with a completeness check: the answer starts a task and no reply, and the task's complete result asks for the reply", async () => {
    const runId = "cascade-held";
    const { media } = await goLive(runId, heldCheck, heldCheckInput);
    await delivered(media, 1);
    await speak(media, 1);
    await expect
      .poll(async () => (await evidence(runId)).tasks)
      .toEqual([{ input: "The talks were clear.", state: "running" }]);
    // A held step: the answer asks the model for nothing.
    expect((await evidence(runId)).requests).toHaveLength(1);

    await probe(runId, "task?index=0&result=complete");
    await expect.poll(async () => (await evidence(runId)).requests).toHaveLength(2);
    expect((await evidence(runId)).requests[1]?.instructions).toEqual({
      kind: "literal",
      text: "<held step>",
    });
    await delivered(media, 2);
  });
});

describe("E1 · Cascade · moves through the host", () => {
  it("E1 · D17 · D29 · Cascade · next_question on Questions cuts the reply that called it and asks the model for the next question at once, with no listening between; the cut reply's response runs on, so the usage is complete", async () => {
    const runId = "cascade-questions";
    const { media } = await goLive(runId, questions, sampleQuestionsInput(sampleQuestionPrompts));
    await delivered(media, 1);
    await speak(media, 1);
    await expect.poll(async () => (await evidence(runId)).requests).toHaveLength(3);
    await expect
      .poll(() => outputs(media.received).map(({ end }) => end))
      .toEqual(["output.ended", "output.cancelled", "output.ended"]);

    // Question 1's reply, then question 2's opening reply, each with its own instructions.
    expect(
      (await evidence(runId)).requests.map(
        ({ instructions }) => Schema.Struct({ text: Schema.String }).pipe(read)(instructions).text,
      ),
    ).toEqual([sampleQuestionPrompts[0], sampleQuestionPrompts[0], sampleQuestionPrompts[1]]);
    // The move wins: no listening opened for the cut reply.
    await expect.poll(() => listenings(media.received).length).toBe(2);
    expect(listenings(media.received)[1]?.afterOutputId).toBe(outputs(media.received)[2]?.outputId);
    expect(
      (await diagnostics(runId)).filter(({ type }) => type === "conversation.transition"),
    ).toEqual([{ type: "conversation.transition", payload: movedToQuestion2 }]);
    expect(await toolCallRecords(runId)).toEqual([
      expect.objectContaining({
        toolName: "next_question",
        state: { phase: "live", step: "question-1" },
        outcome: "transitioned",
        to: { phase: "live", step: "question-2" },
      }),
    ]);

    // The move cut the reply's speech, not its model response: no response was cancelled, and
    // the Run's usage is complete, as package 7's is for the same scenario.
    await setClock(runId, now + 5_000);
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    const usage = decodeRuntimeUsage((await completionOf(runId)).runtimeUsage);
    expect((await evidence(runId)).cancelled).not.toContain("model");
    expect(usage.completeness).toBe("complete");
    // The stand-in's account gives one output token per text piece: one for each of the three
    // responses, the cut reply's included.
    expect(
      usage.observations
        .filter(
          ({ componentRole, measure }) =>
            componentRole === "language_model" && measure === "output_text",
        )
        .reduce((sum, { quantity }) => sum + quantity, 0),
    ).toBe(3);
  });
});

describe("E1 · Cascade · the voice Gate's test options through the host", () => {
  it("E1 · D17 · Cascade · under the Gate's options the model is offered no tools; question 1's answer gets the supplied next_question with no model request, and question 2 is asked at once", async () => {
    const runId = "cascade-gated";
    const { media } = await goLive(runId, questions, sampleQuestionsInput(sampleQuestionPrompts));
    await delivered(media, 1);
    await speak(media, 1);
    await expect.poll(async () => (await evidence(runId)).requests).toHaveLength(2);
    await expect
      .poll(() => outputs(media.received).map(({ end }) => end))
      .toEqual(["output.ended", "output.cancelled", "output.ended"]);

    // The supplied reply, with no speech, is cut by the move it makes. Question 1's opening, then
    // question 2's: no request answered question 1's answer.
    const { requests } = await evidence(runId);
    expect(
      requests.map(({ instructions, tools, toolChoice }) => ({
        text: Schema.Struct({ text: Schema.String }).pipe(read)(instructions).text,
        tools,
        toolChoice,
      })),
    ).toEqual([
      { text: sampleQuestionPrompts[0], tools: [], toolChoice: null },
      { text: sampleQuestionPrompts[1], tools: [], toolChoice: null },
    ]);
    const records = await diagnostics(runId);
    expect(records.filter(({ type }) => type === "gate.test_options")).toEqual([
      { type: "gate.test_options", payload: { noTools: true, suppliedReply: "next_question" } },
    ]);
    expect(records.filter(({ type }) => type === "conversation.transition")).toEqual([
      { type: "conversation.transition", payload: movedToQuestion2 },
    ]);
    await setClock(runId, now + 5_000);
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    const usage = decodeRuntimeUsage((await completionOf(runId)).runtimeUsage);
    expect(usage.completeness).toBe("complete");
  });
});

describe("E2 · Cascade · endings through the host", () => {
  it("E2 · X9 · Cascade · Stop while the reply is produced ends the Run with participant_stopped: the model response is cancelled, the browser clears the output and the session is released", async () => {
    const runId = "cascade-hold-stop";
    const { media } = await goLive(runId, original, originalInput());
    await delivered(media, 1);
    await speak(media, 1);
    await expect.poll(() => outputs(media.received).length).toBe(2);
    await expect.poll(async () => (await evidence(runId)).synthesized).toContain("Let me think");

    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await expect.poll(async () => (await state(runId)).phase).toBe("ended");
    expect(await state(runId)).toMatchObject({
      completion: { endReason: "participant_stopped", warnings: [] },
    });
    expect(outputs(media.received).map(({ end }) => end)).toEqual([
      "output.ended",
      "output.cancelled",
    ]);
    await expect.poll(async () => (await evidence(runId)).cancelled).toContain("model");
    await expect.poll(() => media.closed()).toBe(true);
  });

  it("D19 · D22 · Cascade · Stop while the participant is still answering settles the answer before the session is released: it is in the result, with no warning", async () => {
    const runId = "cascade-stop-answering";
    const { media } = await goLive(runId, original, originalInput());
    await delivered(media, 1);
    // A second of speech with no silence after it: no end of turn, only Ending's settlement.
    await speak(media, 1, false);
    // The attachment carries the audio apart from the Stop's request: let it arrive first.
    await new Promise((resolve) => setTimeout(resolve, 200));

    await setClock(runId, now + 5_000);
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    const completion = await completionOf(runId);
    expect(await state(runId)).toMatchObject({
      completion: { endReason: "participant_stopped", warnings: [] },
    });

    const [opening] = outputs(media.received);

    const snapshot = await createRuntimeTranscriptSnapshot(2, {
      turns: [
        interviewerTurn("Hello there.", opening?.outputId ?? "", 2),
        {
          role: "participant",
          text: "The talks were clear.",
          step: "interviewing",
          commitId: "commit-1",
          ignored: false,
        },
      ],
    });

    expect(completion).toMatchObject({
      transcriptSnapshot: { digest: snapshot.digest, turnCount: 2 },
      transcriptCompleteness: "complete",
    });
    expect(await cascadeRecords(runId, "cascade.input_settled")).toEqual([
      expect.objectContaining({ itemId: "commit-1", characters: 21 }),
    ]);
  });

  it("E3 · X6 · Cascade · the time limit closes Goodbye: its closing sentence is spoken through speech output with no model request, and the Run ends with timebox_reached once it played", async () => {
    const runId = "cascade-goodbye";

    const { media } = await goLive(
      runId,
      goodbye,
      sampleGoodbyeInput({ interviewingDurationMs: 60_000 }),
    );

    await delivered(media, 1);

    // The browser reports its presence every five seconds, up to the time limit.
    for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
      await post(runId, "presence", { runId, mediaPresent: true });
      await advance(runId, 5_000);
    }

    await delivered(media, 2);

    const { requests, synthesized } = await evidence(runId);
    expect(requests).toHaveLength(1);
    expect(synthesized.at(-1)).toBe(sampleClosingSentence);
    const closing = outputs(media.received)[1]?.outputId ?? "";
    expect(await cascadeRecords(runId, "cascade.output_started")).toEqual([
      expect.objectContaining({ says: "reply" }),
      expect.objectContaining({ outputId: closing, says: "sentence" }),
    ]);
    // No listening follows the closing: input closed when it started.
    expect(listenings(media.received)).toHaveLength(1);
    expect((await state(runId)).phase).toBe("closing");

    // The closing plays out, then the margin, then the end.
    await advance(runId, 5_000);
    await advance(runId, 2_000);
    await expect.poll(async () => (await state(runId)).phase).toBe("ended");
    expect(await state(runId)).toMatchObject({
      completion: { endReason: "timebox_reached", warnings: [] },
    });
  });

  it("D29 · D22 · Cascade · the time limit while the participant answers closes Goodbye and settles the answer: it is in the result, and the usage is complete, the answer's speech input with the audio it heard (#1061)", async () => {
    const runId = "cascade-goodbye-answering";

    const { media } = await goLive(
      runId,
      goodbye,
      sampleGoodbyeInput({ interviewingDurationMs: 60_000 }),
    );

    await delivered(media, 1);
    // A second of speech with no silence after it: no end of turn, only the closing's settlement.
    await speak(media, 1, false);
    await new Promise((resolve) => setTimeout(resolve, 200));

    for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
      await post(runId, "presence", { runId, mediaPresent: true });
      await advance(runId, 5_000);
    }

    await delivered(media, 2);
    await advance(runId, 5_000);
    await advance(runId, 2_000);

    const completion = await completionOf(runId);
    expect(await state(runId)).toMatchObject({
      completion: { endReason: "timebox_reached", warnings: [] },
    });
    expect(await cascadeRecords(runId, "cascade.input_settled")).toEqual([
      expect.objectContaining({ itemId: "commit-1", characters: answer.text.length }),
    ]);
    expect(completion).toMatchObject({ transcriptCompleteness: "complete" });
    const usage = decodeRuntimeUsage(completion.runtimeUsage);
    expect(usage.completeness).toBe("complete");
    expect(usage.observations).toContainEqual(
      expect.objectContaining({ componentRole: "speech_to_text", measure: "input_audio" }),
    );
  });

  it("E5 · Cascade · finish_interview closes Original with no farewell: the reply plays out, then the margin, then the end with agent_requested_end", async () => {
    const runId = "cascade-finish";
    const { media } = await goLive(runId, original, originalInput());
    await delivered(media, 1);
    await speak(media, 1);
    await delivered(media, 2);
    expect(listenings(media.received)).toHaveLength(1);
    expect((await state(runId)).phase).toBe("closing");

    await advance(runId, 5_000);
    await advance(runId, 2_000);
    await expect.poll(async () => (await state(runId)).phase).toBe("ended");
    expect(await state(runId)).toMatchObject({
      completion: { endReason: "agent_requested_end", warnings: [] },
    });
    // The call's record names the same positions as the live events (#1257); Original records
    // no Conversation transition.
    expect(await toolCallRecords(runId)).toEqual([
      expect.objectContaining({
        toolName: "finish_interview",
        state: { phase: "live", step: "interviewing" },
        outcome: "transitioned",
        to: { phase: "closing", farewell: false },
      }),
    ]);
    expect(
      (await diagnostics(runId)).filter(({ type }) => type === "conversation.transition"),
    ).toEqual([]);
  });

  it("E1 · D5 · D29 · Cascade · finish_interview closes Goodbye: the reply that called it plays to its end, then the closing's sentence, whose playback follows the reply's in the browser; no response is cancelled, and the usage is complete", async () => {
    const runId = "cascade-finish-goodbye";

    const { media } = await goLive(
      runId,
      goodbye,
      sampleGoodbyeInput({ interviewingDurationMs: 60_000 }),
    );

    await delivered(media, 1);
    await speak(media, 1);
    // Nothing is cut: the reply that called finish_interview ends, then the closing's sentence.
    await expect
      .poll(() => outputs(media.received).map(({ end }) => end))
      .toEqual(["output.ended", "output.ended", "output.ended"]);
    expect((await evidence(runId)).synthesized.slice(-2)).toEqual([
      "Goodbye for now.",
      sampleClosingSentence,
    ]);

    // The stand-ins' audio for the reply, 800 ms, and for the sentence, 900 ms, was delivered at
    // once. The browser plays the sentence after the reply, so it has played 1.7 s on, not 0.9 s
    // on: the Run sees it played at 2 s, not at 1 s, and the margin ends 2 s later.
    await advance(runId, 1_000);
    await advance(runId, 1_000);
    await advance(runId, 1_500);
    expect((await state(runId)).phase).toBe("closing");
    await advance(runId, 1_000);
    await expect.poll(async () => (await state(runId)).phase).toBe("ended");
    const completion = await completionOf(runId);
    expect(await state(runId)).toMatchObject({
      completion: { endReason: "agent_requested_end", warnings: [] },
    });
    expect((await evidence(runId)).cancelled).toEqual([]);
    const usage = decodeRuntimeUsage(completion.runtimeUsage);
    expect(usage.completeness).toBe("complete");
    // The records name the same positions as the live events (#1257).
    expect(await toolCallRecords(runId)).toEqual([
      expect.objectContaining({
        toolName: "finish_interview",
        state: { phase: "live", step: "interviewing" },
        outcome: "transitioned",
        to: { phase: "closing", farewell: true },
      }),
    ]);
    expect(
      (await diagnostics(runId)).filter(({ type }) => type === "conversation.transition"),
    ).toEqual([
      {
        type: "conversation.transition",
        payload: {
          from: { phase: "live", step: "interviewing" },
          to: { phase: "closing", farewell: true },
        },
      },
      {
        type: "conversation.transition",
        payload: { from: { phase: "closing", farewell: true }, to: { phase: "ending" } },
      },
    ]);
  });
});

describe("E6 · Cascade · restarts through the host", () => {
  it("E6 · D21 · Cascade · a restart while live ends the Run with runtime_failed: the session is gone, Ending's operations reach no provider, and no attachment is taken", async () => {
    const runId = "cascade-restart";
    const { media } = await goLive(runId, original, originalInput());
    await delivered(media, 1);

    await platform.dispose();
    platform = await createPlatform();
    await setClock(runId, now + 1_000);
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed", warnings: ["final_input_may_be_incomplete"] },
    });
    expect((await cascadeRecords(runId, "cascade.session_lost")).length).toBe(1);
    const again = await attach(runId);
    expect({ status: again.status, body: await again.json() }).toEqual({
      status: 409,
      body: { error: "cascade_media_unavailable" },
    });
  }, 15_000);
});

/** The browser's events of a Run whose stream is already over, as its data: name and payload. */
async function endedEvents(runId: string) {
  const text = await (
    await platform.dispatchFetch(`${controller(runId, "events")}?durationMs=5000`)
  ).text();

  return text
    .split("\n\n")
    .filter((block) => block.startsWith("event: "))
    .map((block) => {
      const [nameLine = "", dataLine = ""] = block.split("\n");

      return {
        name: nameLine.slice("event: ".length),
        payload: Schema.Record(Schema.String, Schema.Unknown).pipe(read)(
          JSON.parse(dataLine.slice("data: ".length)),
        ),
      };
    });
}

/**
 * Package 7, measured at 2332efbb on its workerd host with its stand-ins (#1170): a Cascade Run
 * restarted before the browser's media attached tells the browser `session.failed` with
 * `cascade_session_lost` and its session, as its Run was still setting up; once the media had
 * attached its Run was live, and a restart tells none.
 */
describe("D12 · Cascade · package 7's session.failed through the host", () => {
  it("D12 · Cascade · a restart before the browser's media attached tells the browser session.failed with cascade_session_lost; one after it attached tells none", async () => {
    const unattached = "cascade-told-unattached";
    await setClock(unattached, now);

    const started = await post(
      unattached,
      "connection",
      startBody(unattached, original, originalInput()),
    );

    expect(started.status).toBe(200);

    const attached = "cascade-told-attached";
    await setClock(attached, now);
    expect(
      (await post(attached, "connection", startBody(attached, original, originalInput()))).status,
    ).toBe(200);
    await attachMedia(attached);
    // The attachment connected the execution: its startup stage is recorded, before browser audio.
    await expect
      .poll(async () =>
        (await diagnostics(attached)).flatMap(({ type, payload }) =>
          type === "runtime.startup"
            ? [loose({ stage: Schema.String }).pipe(read)(payload).stage]
            : [],
        ),
      )
      .toContain("sessionConnected");
    expect((await state(attached)).phase).toBe("starting");

    await platform.dispose();
    platform = await createPlatform();

    const failures = async (runId: string) =>
      (await endedEvents(runId)).filter(({ name }) => name === "session.failed");

    expect({
      unattached: await failures(unattached),
      attached: await failures(attached),
    }).toEqual({
      unattached: [
        {
          name: "session.failed",
          payload: {
            event: "session.failed",
            // The Run wakes on the restarted Runtime, whose clock starts again at the test's start.
            observedAt: new Date(clockStart).toISOString(),
            runId: unattached,
            // Package 7 also named the session it recorded at Start; the host keeps none before
            // the media attaches, so after a restart it names none.
            message: "cascade_session_lost",
          },
        },
      ],
      attached: [],
    });
  });
});

describe("D12 · Cascade · the browser's media attachment", () => {
  it("D12 · Cascade · the browser closing its media attachment while live ends the Run as runtime_failed, as package 7 ends a Live Run whose media detached", async () => {
    const runId = "cascade-detached";
    const { media } = await goLive(runId, original, originalInput());
    await delivered(media, 1);

    media.socket.close();
    await expect.poll(async () => (await state(runId)).phase).toBe("ended");
    expect(await state(runId)).toMatchObject({ completion: { endReason: "runtime_failed" } });
    expect(await cascadeRecords(runId, "cascade.media_detached")).toEqual([
      { source: "cascade_execution", provider: "cascade", reason: "browser_closed" },
    ]);

    // Package 7 records the lost media as the Run's degradation, measured at 87e5b04c (#1154).
    const degradations = (await diagnostics(runId))
      .filter(({ type }) => type === "runtime.live_degraded")
      .map(({ payload }) => {
        const { sessionId, ...rest } = loose({ sessionId: Schema.String }).pipe(read)(payload);

        return { ...rest, session: sessionId.startsWith("cascade_") };
      });

    expect(degradations).toEqual([
      {
        source: "runtime_controller",
        errorText: "cascade_media_detached",
        degradationKind: "session_failed",
        session: true,
      },
    ]);
  });

  /**
   * Package 7, measured at 87e5b04c on its workerd host with its stand-ins (#1154): media lost
   * during Goodbye's closing fails the closing at once; the interview is interrupted with the
   * reason kept and `closing_response_failed`, and Goodbye's closing reports its own failure, so no
   * `runtime.live_degraded` is recorded.
   */
  it("D12 · D22 · Cascade · media lost during Goodbye's closing interrupts the interview with the reason kept and closing_response_failed, and records no live degradation, as package 7's", async () => {
    const runId = "cascade-goodbye-detached";

    const { media } = await goLive(
      runId,
      goodbye,
      sampleGoodbyeInput({ interviewingDurationMs: 60_000 }),
    );

    await delivered(media, 1);

    for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
      await post(runId, "presence", { runId, mediaPresent: true });
      await advance(runId, 5_000);
    }

    await delivered(media, 2);
    expect((await state(runId)).phase).toBe("closing");

    media.socket.close();
    expect(await completionOf(runId)).toMatchObject({ outcome: "interrupted" });
    expect(await state(runId)).toMatchObject({
      completion: { endReason: "timebox_reached", warnings: ["closing_response_failed"] },
    });
    expect(
      (await diagnostics(runId)).filter(({ type }) => type === "runtime.live_degraded"),
    ).toEqual([]);
  });
});

describe("D12 · Cascade · package 7's failure records through the host", () => {
  /**
   * Package 7's language model fails a response that does not start to answer within 15 s inside
   * its adapter, under the provider's own code (`providerTimeLimits.ts`,
   * `cerebrasChatCompletions.ts`, `openaiResponses.ts`), and its session's failure is the Run's
   * degradation with that code (#1154's measurement: every Cascade failure records
   * `session_failed` with its code). The core's own wait for the same start records the same
   * (#1156).
   */
  it.each([
    { provider: "cerebras", settings: undefined, errorText: "cerebras_response_start_timeout" },
    {
      provider: "openai",
      settings: { languageModel: { provider: "openai" } } satisfies CascadeGroups,
      errorText: "openai_response_start_timeout",
    },
  ])(
    "D12 · X8 · Cascade · a reply whose model response does not start to answer within 15 s fails the Run and records package 7's limit for the chosen model ($provider)",
    async ({ provider, settings, errorText }) => {
      const runId = `cascade-stall-${provider}`;
      const { media } = await goLive(runId, original, originalInput(), settings);
      await delivered(media, 1);
      await speak(media, 1);
      await expect.poll(async () => (await evidence(runId)).requests.length).toBe(2);

      for (let elapsed = 0; elapsed < 15_000; elapsed += 5_000) {
        await post(runId, "presence", { runId, mediaPresent: true });
        await advance(runId, 5_000);
      }

      await expect.poll(async () => (await state(runId)).phase).toBe("ended");
      expect(await state(runId)).toMatchObject({ completion: { endReason: "runtime_failed" } });

      const degradations = (await diagnostics(runId))
        .filter(({ type }) => type === "runtime.live_degraded")
        .map(({ payload }) => {
          const { sessionId, ...rest } = loose({ sessionId: Schema.String }).pipe(read)(payload);

          return { ...rest, session: sessionId.startsWith("cascade_") };
        });

      expect(degradations).toEqual([
        {
          source: "runtime_controller",
          errorText,
          degradationKind: "session_failed",
          session: true,
        },
      ]);
    },
  );
});

describe("D11 · Cascade · Start's settings (#1020), refusals and usage through the host", () => {
  it("D11 · Cascade · a Start's Cascade settings are accepted as package 7 accepts them; settings it refuses, and a Runtime without Cascade's credentials, refuse the Start before any Run", async () => {
    const runId = "cascade-settings";
    await setClock(runId, now);

    const accepted = await post(runId, "connection", {
      ...startBody(runId, original, originalInput()),
      executionSettings: {
        speechInput: { provider: "soniox", endpointSensitivity: 0.2 },
        languageModel: { provider: "cerebras" },
        speechOutput: { provider: "soniox", voice: "Nina" },
      },
    });

    expect(accepted.status).toBe(200);
    expect(decodeStartAnswer(await accepted.json()).diagnostics.settingsSummary).toEqual({
      model: "cascade-v1/original-interview",
      maxOutputTokens: "inf",
      // Cerebras's model, with its default (#1135).
      languageModel: { provider: "cerebras", model: "qwen-3.8-27b" },
      // A Start that names no language speaks and listens in English.
      speechInput: {
        provider: "soniox",
        model: "stt-rt-v5",
        endpointSensitivity: 0.2,
        maxEndpointDelayMs: null,
        endpointLatencyAdjustmentLevel: null,
        language: "en",
      },
      speechOutput: { provider: "soniox", model: "tts-rt-v2", voice: "Nina", language: "en" },
    });

    // A Start in French gives both speech providers French.
    const french = await post("cascade-settings-french", "connection", {
      ...startBody("cascade-settings-french", original, originalInput()),
      language: "fr",
    });

    expect(french.status).toBe(200);
    expect(decodeStartAnswer(await french.json()).diagnostics.settingsSummary).toMatchObject({
      speechInput: { language: "fr" },
      speechOutput: { language: "fr" },
    });

    // A Start chooses each component's other provider, with Gradium's turn settings.
    const chosen = await post("cascade-settings-chosen", "connection", {
      ...startBody("cascade-settings-chosen", original, originalInput()),
      executionSettings: {
        speechInput: { provider: "gradium", turnSteps: 2, turnThreshold: 0.6 },
        languageModel: { provider: "openai" },
        speechOutput: { provider: "gradium", voice: "Everly" },
      },
    });

    expect(chosen.status).toBe(200);
    expect(decodeStartAnswer(await chosen.json()).diagnostics.settingsSummary).toMatchObject({
      speechInput: {
        provider: "gradium",
        model: "default",
        delayInFrames: 10,
        turnHorizon: 2,
        turnThreshold: 0.6,
        turnSteps: 2,
      },
      languageModel: { provider: "openai", model: "gpt-5.4-mini-2026-03-17" },
      speechOutput: { provider: "gradium", model: "default", voice: "Everly" },
    });

    const refusals = [
      {
        runId: "cascade-settings-refused",
        body: {
          executionSettings: {
            ...standInRunProviders,
            speechOutput: { provider: "soniox", voice: "<unknown voice>" },
          },
        },
      },
      // A Start names a provider for each component: Runtime chooses none (#1198).
      {
        runId: "cascade-settings-unnamed",
        body: {
          executionSettings: {
            speechInput: { provider: "soniox" },
            speechOutput: { provider: "soniox" },
          },
        },
      },
      // Cerebras accepts no `minimal` reasoning effort.
      { runId: "cascade-settings-effort", body: { reasoningEffort: "minimal" } },
      { runId: "cascade-nokeys", body: {} },
      // A language Runtime does not offer, and French with Gradium's English voice, are refused
      // before the credentials are checked: this environment holds no Gradium key.
      { runId: "cascade-language-unoffered", body: { language: "de" } },
      {
        runId: "cascade-environment-voice",
        body: {
          language: "fr",
          executionSettings: {
            ...standInRunProviders,
            speechOutput: { provider: "gradium", voice: "Everly" },
          },
        },
      },
      // The Worker's environment holds only Soniox's and Cerebras's credentials: a Run naming
      // another provider needs that provider's own.
      {
        runId: "cascade-environment-gradium",
        body: {
          executionSettings: { ...standInRunProviders, speechInput: { provider: "gradium" } },
        },
      },
      {
        runId: "cascade-environment-openai",
        body: {
          executionSettings: { ...standInRunProviders, languageModel: { provider: "openai" } },
        },
      },
    ];

    const answers = [];

    for (const refusal of refusals) {
      const response = await post(refusal.runId, "connection", {
        ...startBody(refusal.runId, original, originalInput()),
        ...refusal.body,
      });

      answers.push({
        status: response.status,
        error: Schema.Struct({ error: Schema.String }).pipe(read)(await response.json()).error,
        state: (await platform.dispatchFetch(controller(refusal.runId))).status,
      });
    }

    expect(answers).toEqual([
      { status: 400, error: "invalid_execution_settings", state: 404 },
      { status: 400, error: "invalid_execution_settings", state: 404 },
      { status: 400, error: "invalid_execution_settings", state: 404 },
      { status: 503, error: "missing_credentials:SONIOX_API_KEY", state: 404 },
      { status: 400, error: "unsupported_language:de", state: 404 },
      { status: 400, error: "unsupported_voice:Everly:fr", state: 404 },
      { status: 503, error: "missing_credentials:GRADIUM_API_KEY", state: 404 },
      { status: 503, error: "missing_credentials:OPENAI_API_KEY", state: 404 },
    ]);
  });

  it("D29 · Cascade · usage a provider reports outside what Cascade's providers declare is left out of the result, which marks its usage incomplete, as package 7 checks it", async () => {
    const declaredRun = "cascade-usage";
    const undeclaredRun = "cascade-undeclared";
    // Its Start chooses the other model and speech output, whose stand-ins report as them.
    const chosenRun = "cascade-chosen-usage";

    const chosen: CascadeGroups = {
      languageModel: { provider: "openai" },
      speechOutput: { provider: "gradium" },
    };

    const usage = [];

    for (const runId of [declaredRun, undeclaredRun, chosenRun]) {
      const { media } = await goLive(
        runId,
        original,
        originalInput(),
        runId === chosenRun ? chosen : undefined,
      );

      await delivered(media, 1);
      await setClock(runId, now + 5_000);
      await post(runId, "complete", { runId, endReason: "participant_stopped" });
      const parsed = decodeRuntimeUsage((await completionOf(runId)).runtimeUsage);
      usage.push({
        completeness: parsed.completeness,
        components: parsed.observations.map(({ componentRole, provider }) => [
          componentRole,
          provider,
        ]),
      });
    }

    expect(usage).toEqual([
      {
        completeness: "complete",
        components: [
          ["language_model", "cerebras"],
          ["language_model", "cerebras"],
          ["text_to_speech", "soniox"],
          ["text_to_speech", "soniox"],
        ],
      },
      {
        completeness: "incomplete",
        components: [
          ["language_model", "cerebras"],
          ["language_model", "cerebras"],
        ],
      },
      {
        completeness: "complete",
        components: [
          ["language_model", "openai"],
          ["language_model", "openai"],
          ["text_to_speech", "gradium"],
          ["text_to_speech", "gradium"],
        ],
      },
    ]);
  });

  it("D29 · Cascade · a language model's retry of a refused attempt and the refusal it fails with are recorded as package 7 records them, and the Run ends as a Runtime failure", async () => {
    const runId = "cascade-refusal";
    await setClock(runId, now);
    expect(
      (await post(runId, "connection", startBody(runId, original, originalInput()))).status,
    ).toBe(200);
    await attachMedia(runId);
    await expect.poll(async () => (await state(runId)).phase).toBe("starting");
    await post(runId, "media-ready", { runId });
    await expect.poll(async () => (await state(runId)).phase).toBe("ended");
    expect(await state(runId)).toMatchObject({ completion: { endReason: "runtime_failed" } });
    // The opening is the Run's only output: its retry, then its failure naming the refusal.
    expect(await cascadeRecords(runId, "cascade.model_retry")).toEqual([
      expect.objectContaining({ refusal: "queue_exceeded", attempt: 1, waitMs: 500 }),
    ]);
    expect(await cascadeRecords(runId, "cascade.output_failed")).toEqual([
      expect.objectContaining({
        code: "cerebras_http_429",
        refusal: "queue_exceeded",
        attempts: 2,
      }),
    ]);
  });
});

describe("D29 · Cascade · Gradium's speech input through the host", () => {
  it("D29 · X7 · Cascade · Gradium STT, chosen at Start with its turn settings, decides when the participant's turn ends: the turn ends at the flush its rule sent, the reply follows from the history, and its usage is admitted", async () => {
    const runId = "cascade-gradium-turn";
    await setClock(runId, now);

    const started = await post(runId, "connection", {
      ...startBody(runId, original, originalInput()),
      executionSettings: {
        ...standInRunProviders,
        speechInput: { provider: "gradium", delayInFrames: 12, turnThreshold: 0.6, turnSteps: 2 },
      },
    });

    expect(started.status).toBe(200);
    const media = await attachMedia(runId);
    await expect.poll(async () => (await state(runId)).phase).toBe("starting");
    await post(runId, "media-ready", { runId });
    await expect.poll(async () => (await state(runId)).phase).toBe("live");
    await delivered(media, 1);
    await speak(media, 1);
    await delivered(media, 2);

    const { requests, gradium } = await evidence(runId);
    // The Start's rule, two steps above 0.6, fires on the fourth step: 0.55 restarts the count.
    // Gradium's default rule, three steps above 0.5, would have fired on the third. The answer's
    // opportunity is the first recognition connection; the next opportunity opens another.
    expect(gradium[0]).toEqual({
      apiKey: "gradium-test-key",
      setup: { language: "en", delay_in_frames: 12 },
      flushes: [{ flushId: 1, stepsBefore: 4 }],
    });
    expect(requests[1]?.history.at(-1)).toEqual({ role: "participant", text: answer.text });
    expect(await cascadeRecords(runId, "cascade.turn_admitted")).toEqual([
      expect.objectContaining({ itemId: "commit-1", characters: answer.text.length }),
    ]);

    await setClock(runId, now + 5_000);
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    const usage = decodeRuntimeUsage((await completionOf(runId)).runtimeUsage);
    expect(usage.completeness).toBe("complete");
    expect(usage.observations).toContainEqual(
      expect.objectContaining({
        componentRole: "speech_to_text",
        provider: "gradium",
        model: "default",
        measure: "input_audio",
      }),
    );
  });
});
