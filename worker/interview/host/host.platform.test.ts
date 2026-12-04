/**
 * The host on workerd (Alchemy's local runtime), reached through Runtime's real methods over the
 * Run controller's typed RPC stub, which the test calls over Runtime's former routes
 * (`worker/runtime/testing/localRuntime.ts`), with the host bound as the Run's controller, and
 * OpenAI replaced by package 7's Realtime test driver and its fake side connection. The test
 * process plays OpenAI's side of the side connection: it answers each command Carry out sends as
 * OpenAI does, and speaks the replies a scenario needs. Time is the test's: the Worker's clock
 * reads a value the test sets, and the test fires the alarm when it moves the clock past a
 * deadline. The application's receivers are a stand-in at the delivery transport: it records each
 * delivery and answers as the test sets, as a receiver that stores what it gets by default.
 */
import { Schema } from "effect";
import {
  PlatformSocket,
  startPlatform,
  type Platform,
} from "../../shared/testing/localPlatform.ts";
import { read, loose } from "../../shared/testing/schemaReads.ts";
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { platformBuildOptions } from "../../shared/testing/platformBuild.ts";
import { diagnosticPageSchema, type DiagnosticRow } from "./diagnosticPage.ts";
import type {
  RuntimeDiagnosticsContext,
  RuntimeLanguage,
} from "../../shared/contracts/runtimeStart.ts";
import { startupObservationSchema } from "../../shared/contracts/startupDiagnostics.ts";
import {
  completedResultSchema,
  runtimeUsageAggregateSchema,
} from "../../shared/contracts/runtimeTerminalResult.ts";
import { createRuntimeTranscriptSnapshot } from "../../shared/runtimeTranscriptSnapshot.ts";
import { hostDiagnostics } from "./diagnosticCatalog.ts";
import { liveEventNames } from "./outward.ts";
import { questionsInterviewDiagnostics as questionsDiagnostics } from "../../shared/contracts/conversationRecords.ts";
import { executionDiagnostics as realtimeDiagnostics } from "../../providers/openaiRealtime/diagnostics.ts";
import type { RealtimeExecutionSettings } from "../../providers/openaiRealtime/settings.ts";
import { runtimeToolCallPayloadSchema } from "../../runtime/toolCallRecord.ts";
import { createInterviewConversationInput } from "../../runtime/testing/interviewConversationPreset.ts";
import {
  sampleClosingSentence,
  sampleGoodbyeInput,
  sampleQuestionsInput,
} from "../../runtime/testing/sampleInterviews.ts";

let platform: Platform;
let script: string;
let persistence: string;

/** The test's clock: far from the real one, so no alarm fires unless the test fires it. */
const clockStart = Date.UTC(2040, 0, 1);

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
        bindings: {
          OPENAI_API_KEY: "test-key",
          TEST_CLOCK_START: clockStart,
          // Cloudflare's version metadata, as the Runtime's `version_metadata` binding gives it.
          VERSION_METADATA: {
            id: "runtime-version-test",
            tag: "",
            timestamp: "2040-01-01T00:00:00Z",
          },
          // The suite runs once more with the diagnostic log switched off (`vite.config.ts`).
          TEST_DIAGNOSTIC_LOG: process.env.EVENTPULSE_TEST_DIAGNOSTIC_LOG ?? "on",
        },
      },
    ],
  });
}

beforeAll(async () => {
  persistence = await mkdtemp(join(tmpdir(), "interview-host-"));

  const bundle = await build({
    ...platformBuildOptions,
    stdin: {
      contents: `
        import { Context, Effect, Layer } from "effect";
        import { InterviewHost } from "./worker/runtime/testing/platformHost.ts";
        import { hostLayer } from "./worker/interview/host/hostLayer.ts";
        import { RunStore } from "./worker/interview/host/store.ts";
        import { RunDiagnosticLog } from "./worker/interview/host/diagnosticLog.ts";
        import { HostCatalog, HostDelivery } from "./worker/interview/host/services.ts";
        import { HostTaskKinds } from "./worker/interview/host/tasks.ts";
        import { gateLayer } from "./worker/interview/host/gate.ts";
        import { HostGate } from "./worker/interview/host/services.ts";
        import { declareRuntime } from "./worker/interview/host/declaration.ts";
        import { hostedRealtime } from "./worker/interview/host/realtimeHost.ts";
        import { TaskFailed } from "./worker/interview/tasks/runner.ts";
        import { catalog, startFromCatalog } from "./worker/interview/catalog.ts";
        import { startRun } from "./worker/interview/run/start.ts";
        import { sentenceDesign } from "./worker/interview/capabilities/designs.testing.ts";
        import { lookupDesign, themesDesign } from "./worker/interview/designs/api/exampleDesigns.testing.ts";
        import { localRuntime } from "./worker/runtime/testing/localRuntime.ts";
        import { storedAnswer } from "./worker/runtime/testing/storingDelivery.ts";
        import { ApplicationRefused, ApplicationUnanswered } from "./worker/runtime/applicationCallbacks.ts";
        import { realtimeTestDriver } from "./worker/providers/openaiRealtime/testing/testDriver.ts";
        import { createFakeRealtimeSideConnection } from "./worker/providers/openaiRealtime/testing/fakeSideConnection.ts";
        import { providerFailure, providerSuccess } from "./worker/runtime/providerOutcomes.ts";

        let clockAt = null;
        const realNow = Date.now.bind(Date);
        Date.now = () => clockAt ?? realNow();
        // Every interview on Realtime, which the host serves here.
        const onRealtime = declareRuntime({ "original-interview": [hostedRealtime], "goodbye-interview": [hostedRealtime], "questions-interview": [hostedRealtime] });
        const evidence = new Map();
        const failNextWrite = new Set();
        const receivers = new Map();
        const of = (name) => {
          if (!evidence.has(name)) evidence.set(name, { sides: [], reading: null, closes: [], openSide: null, calls: [], hangups: [], writes: [], readiness: [], tasks: [], deliveries: [], recorded: [] });
          return evidence.get(name);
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
            const driver = realtimeTestDriver({
              createCall: async (input) => {
                runEvidence.calls.push({ instructions: input.session.instructions, tools: input.session.tools.map((tool) => tool.name), turnDetection: input.session.inputAudio.turnDetection, transcription: input.session.inputAudio.transcription });
                // A Run named for it has its call refused by OpenAI, which names no call.
                if (name.includes("refused-call"))
                  return providerFailure({ stage: "provider_call", code: "provider_call_failed", providerStatus: 500, requestId: "req_refused", retryable: false });
                const callId = "rtc_" + name.replaceAll("-", "_");
                await input.onCallIdentified?.({ status: 201, responseContentType: "application/sdp", sessionLocation: "https://provider.test/" + callId, sessionId: callId, upstreamRequestId: "req_call" });
                return providerSuccess({ status: 201, answerSdp: "answer-sdp", responseContentType: "application/sdp", sessionLocation: "https://provider.test/" + callId, sessionId: callId, upstreamRequestId: "req_call" });
              },
              connectSideband: async () => {
                // A Run named for it never connects: its execution is still connecting.
                if (name.includes("connecting")) return new Promise(() => undefined);
                // A Run named for it has its side connection refused, 4 ms after it was asked for.
                if (name.includes("refused-side")) {
                  clockAt += 4;
                  return providerFailure({ stage: "sideband_connect", code: "sideband_connect_failed", providerStatus: 503, retryable: false });
                }
                // A Run named for it has its side connection open only when the test opens it.
                if (name.includes("late-side")) await new Promise((resolve) => { runEvidence.openSide = resolve; });
                const side = createFakeRealtimeSideConnection();
                runEvidence.sides.push(side);
                // A Run named for it has a command the side connection cannot carry: its opening's
                // reply, or, once a reply was asked for, a session update.
                const refuses = name.includes("unsendable-opening")
                  ? (command) => command.type === "response.create"
                  : name.includes("unsendable-update")
                    ? (command, replied) => replied && command.type === "session.update"
                    : () => false;
                let replied = false;
                const native = side.connection;
                // Each OpenAI event the Runtime has taken in: its listener returned, and the pass
                // the event leads to ran within it, since the Runtime reads the connection
                // synchronously. The test waits on this count, not on a pause: a probe waiting on it
                // is woken at each change, and when the connection closes.
                const reading = { takenIn: 0, open: () => native.readyState === 1, waiting: new Set() };
                const wake = () => { for (const each of reading.waiting) each(); };
                runEvidence.reading = reading;
                native.addEventListener("close", wake);
                const counted = new Map();
                return providerSuccess({
                  get readyState() { return native.readyState; },
                  accept: () => native.accept(),
                  // Each close the Runtime asks for, with its reason.
                  close: (code, reason) => {
                    runEvidence.closes.push(reason);
                    native.close(code, reason);
                    wake();
                  },
                  addEventListener: (type, listener) => {
                    if (type !== "message") return native.addEventListener(type, listener);
                    const counting = (event) => {
                      try { listener(event); } finally { reading.takenIn += 1; wake(); }
                    };
                    counted.set(listener, counting);
                    native.addEventListener(type, counting);
                  },
                  removeEventListener: (type, listener) => native.removeEventListener(type, counted.get(listener) ?? listener),
                  send(data) {
                    const command = JSON.parse(data);
                    if (refuses(command, replied)) throw new Error("the side connection cannot carry it");
                    if (command.type === "response.create") replied = true;
                    native.send(data);
                  },
                });
              },
              hangUp: async (input) => {
                runEvidence.hangups.push(input.callId);
                return providerSuccess({ status: 204, upstreamRequestId: "req_hangup" });
              },
            });
            const store = Layer.effect(RunStore, Effect.map(RunStore.make, (real) => RunStore.of({
              ...real,
              writePass(write) {
                if (failNextWrite.delete(name)) throw new Error("storage refused the write");
                const bytes = real.writePass(write);
                runEvidence.writes.push(bytes);
                return bytes;
              },
            })));
            const delivery = Layer.succeed(HostDelivery, {
              // A Run named for it has its authorization fail as the delivery composition fails it:
              // refused with a code the host's contract names, unanswered by the application, or
              // answered with a receipt that breaks its contract.
              authorize: () => Effect.suspend(() => {
                if (name.includes("authorization-refused")) return Effect.fail(new Error("runtime_delivery_unauthorized"));
                if (name.includes("authorization-unanswered"))
                  return Effect.fail(new Error("runtime_delivery_unavailable", { cause: new Error('Worker "eventpulse-lab" not found. Make sure it is running locally.') }));
                if (name.includes("authorization-broken")) return Effect.fail(new Error("the admission receipt names no runId"));
                return Effect.void;
              }),
              deliver: (_target, callback, delivered) => Effect.suspend(() => {
                if (callback === "reportReadiness") {
                  runEvidence.readiness.push(delivered);
                  return Effect.succeed(storedAnswer(callback, delivered));
                }
                runEvidence.deliveries.push({ callback, body: delivered, at: Date.now() });
                // The receiver answers as the test set it; by default it stores what it gets.
                switch (receivers.get(name) ?? "stores") {
                  case "unreachable":
                    return Effect.fail(new ApplicationUnanswered({ cause: new Error("receiver unreachable") }));
                  case "unavailable":
                    return Effect.fail(new ApplicationRefused({ status: 503 }));
                  case "refuses":
                    return Effect.fail(new ApplicationRefused({ status: 409, error: "conflict" }));
                }
                return Effect.succeed(storedAnswer(callback, delivered));
              }),
            });
            // The real catalog, one test design requiring a capability Realtime does not offer, and
            // the test designs that start tasks (B1, B2).
            const testDesigns = { "sentence-test-input/v1": sentenceDesign, "lookup-test-input/v1": lookupDesign, "themes-test-input/v1": themesDesign };
            const testCatalog = Layer.succeed(HostCatalog, {
              start: (execution, contract, input, now) =>
                contract in testDesigns
                  ? startRun({ design: testDesigns[contract], execution, input, now })
                  : startFromCatalog(execution, contract, input, now),
            });
            // Each task waits for the test process to settle it; a Run named for it runs no kind,
            // or gives up on a task after 50 ms.
            const taskKind = (kind) => ({
              maxDurationMs: name.includes("slow") ? 50 : 60_000,
              run: (input) => Effect.callback((resume) => {
                const task = { kind, input, state: "running", resume };
                runEvidence.tasks.push(task);
                return Effect.sync(() => { if (task.state === "running") task.state = "interrupted"; });
              }),
            });
            const tasks = Layer.succeed(HostTaskKinds, new Map(name.includes("nokinds") ? [] : [["lookup", taskKind("lookup")], ["themes", taskKind("themes")]]));
            // A Run named for it runs under the voice Gate's test options, as a local build selects them.
            const gate = name.includes("gate") ? gateLayer({ noTools: true, suppliedNextQuestion: true }) : HostGate.none;
            // With the diagnostic log switched off, every Run but the log's own records nothing.
            // Otherwise the log is the local Runtime's, with its reader. Either way the test keeps
            // each record the Run recorded, as the log was given it.
            const log = env.TEST_DIAGNOSTIC_LOG === "off" && !name.startsWith("log-") ? RunDiagnosticLog.off : RunDiagnosticLog.readable;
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
            // A Run named for it is hosted as production hosts it: with the host's own log, which
            // has no reader.
            if (name.includes("production-log"))
              return hostLayer(ctx, env, onRealtime, { driver, store, delivery, catalog: testCatalog, tasks, gate });
            // A Run named for it is hosted where Original alone is declared, with the catalog its
            // declaration narrows.
            if (name.includes("original-only"))
              return hostLayer(ctx, env, declareRuntime({ "original-interview": [hostedRealtime] }), { driver, store, delivery, tasks, gate, diagnosticLog });
            return hostLayer(ctx, env, onRealtime, { driver, store, delivery, catalog: testCatalog, tasks, gate, diagnosticLog });
          }
          async fetch(request) {
            const url = new URL(request.url);
            const runEvidence = of(this.probe.id.name);
            const side = runEvidence.sides.at(-1);
            switch (url.pathname) {
              case "/probe/provider":
                return side === undefined ? new Response("not connected", { status: 409 }) : new Response(null, { status: 101, webSocket: side.provider });
              case "/probe/open-side": {
                // Opens the side connection a Run named for it is still waiting for.
                const opening = runEvidence.openSide;
                runEvidence.openSide = null;
                opening?.();
                return Response.json({ opened: opening !== null });
              }
              case "/probe/side": {
                // What the Runtime took in from its latest side connection, whether it still reads
                // it, and the commands it sent: settle's view, without the rest of the evidence.
                // It answers once the Runtime has taken in the events the test sent, or stopped
                // reading, or after a second, so that one request covers the events in flight.
                const reading = runEvidence.reading;
                const sent = Number(url.searchParams.get("sent") ?? "0");
                const open = () => {
                  try {
                    return reading?.open() ?? false;
                  } catch {
                    // A connection of an object that left memory is read by no one.
                    return false;
                  }
                };
                if (reading !== null && reading.takenIn < sent && open())
                  await new Promise((resolve) => {
                    const finish = () => { reading.waiting.delete(check); clearTimeout(timer); resolve(); };
                    const check = () => { if (reading.takenIn >= sent || !open()) finish(); };
                    const timer = setTimeout(finish, 1_000);
                    reading.waiting.add(check);
                  });
                return Response.json({ commands: runEvidence.sides.flatMap((s) => s.commands), takenIn: reading?.takenIn ?? 0, open: open() });
              }
              case "/probe/writes":
                // The bytes of each write the store made for the Run, in order.
                return Response.json(runEvidence.writes);
              case "/probe/evidence":
                return Response.json({ commands: runEvidence.sides.flatMap((s) => s.commands), sides: runEvidence.sides.length, closes: runEvidence.closes, sideAwaited: runEvidence.openSide !== null, calls: runEvidence.calls, hangups: runEvidence.hangups, writes: runEvidence.writes, readiness: runEvidence.readiness, tasks: runEvidence.tasks.map(({ kind, input, state }) => ({ kind, input, state })), deliveries: runEvidence.deliveries, recorded: runEvidence.recorded, alarmAt: await this.probe.storage.getAlarm() });
              case "/probe/receiver":
                receivers.set(this.probe.id.name, url.searchParams.get("answers"));
                return Response.json({ ok: true });
              case "/probe/clock":
                clockAt = Number(url.searchParams.get("at"));
                return Response.json({ ok: true });
              case "/probe/alarm":
                await this.alarm();
                return Response.json({ ok: true });
              case "/probe/task": {
                // Settles the task started n-th, with a result or a failure, if it still runs.
                const task = runEvidence.tasks[Number(url.searchParams.get("index"))];
                const body = await request.json();
                if (task?.state !== "running") return Response.json({ settled: false });
                task.state = "settled";
                task.resume("fail" in body ? Effect.fail(new TaskFailed({ message: body.fail })) : Effect.succeed(body.result));
                return Response.json({ settled: true });
              }
              case "/probe/fail-next-write":
                failNextWrite.add(this.probe.id.name);
                return Response.json({ ok: true });
              case "/probe/row": {
                const table = url.searchParams.get("table");
                if (request.method === "POST") {
                  this.probe.storage.sql.exec("UPDATE " + table + " SET row = ?", await request.text());
                  return Response.json({ ok: true });
                }
                return Response.json(this.probe.storage.sql.exec("SELECT row FROM " + table).toArray());
              }
              case "/probe/log": {
                // The diagnostic log, read as a person reads it through Cloudflare's query.
                const present = this.probe.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'diagnostic_log'").toArray().length > 0;
                return Response.json({ rows: present ? this.probe.storage.sql.exec("SELECT seq, at, kind, version, payload FROM diagnostic_log ORDER BY seq").toArray() : null });
              }
              case "/probe/evict":
                // The object leaves memory, as the platform evicts it: the next request builds a
                // fresh instance from storage. workerd stays up.
                this.probe.abort("evicted");
                return Response.json({ ok: true });
              case "/probe/log-refuse":
                // The storage refuses the log's writes while the trigger stands.
                this.probe.storage.sql.exec(url.searchParams.get("on") === "1"
                  ? "CREATE TRIGGER refuse_log BEFORE INSERT ON diagnostic_log BEGIN SELECT RAISE(ABORT, 'storage refused the row'); END"
                  : "DROP TRIGGER IF EXISTS refuse_log");
                return Response.json({ ok: true });
              case "/probe/package7": {
                // Package 7's tables, as its runtime left a Run in them before the switch-over.
                const tables = () => this.probe.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'runtime_%' ORDER BY name").toArray().map(({ name }) => name);
                if (request.method === "POST") {
                  const body = await request.json();
                  // Before #982, package 7 named the provider session provider_call_id.
                  const session = body.before982 === true ? "provider_call_id" : "session_id";
                  this.probe.storage.sql.exec("CREATE TABLE runtime_controller_state (run_id TEXT PRIMARY KEY, controller_identity TEXT NOT NULL, phase TEXT NOT NULL, " + session + " TEXT)");
                  this.probe.storage.sql.exec("CREATE TABLE runtime_controller_events (id INTEGER PRIMARY KEY, event_name TEXT NOT NULL, payload_json TEXT NOT NULL)");
                  this.probe.storage.sql.exec("CREATE TABLE runtime_acceptance_fence (run_id TEXT PRIMARY KEY)");
                  this.probe.storage.sql.exec("INSERT INTO runtime_controller_state (run_id, controller_identity, phase, " + session + ") VALUES (?, 'interview-runtime-controller', ?, ?)", body.runId, body.phase, body.sessionId);
                }
                return Response.json(tables());
              }
              case "/probe/sever":
                for (const each of runEvidence.sides) each.sever();
                return Response.json({ ok: true });
              case "/probe/side-error":
                side?.raiseError();
                return Response.json({ ok: side !== undefined });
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
            return localRuntime(onRealtime, env).fetch(request);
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

/** The provider sockets the test process opened, closed after each test. */
const openSockets: PlatformSocket[] = [];

/**
 * The browser event streams the test process opened, each read from the moment it arrives and
 * cancelled after each test if it is still open: an open stream holds the platform's shutdown,
 * and so a later restart, for seconds.
 *
 * Reading starts at once because the platform's `dispatchFetch` answers with Node's undici
 * Response, and undici cancels the body of a dropped Response that no one has started reading. A
 * stream left unread until the end of a test is cancelled whenever the garbage collector runs in
 * between, and then reads as "Body has already been read".
 */
const openStreams: Promise<ReadableStreamDefaultReader<Uint8Array>>[] = [];

afterEach(async () => {
  now += 3_600_000;

  for (const socket of openSockets.splice(0))
    if (socket.readyState === PlatformSocket.READY_STATE_OPEN) socket.close();

  for (const stream of openStreams.splice(0)) {
    const reader = await stream.catch(() => null);
    await reader?.cancel().catch(() => null);
  }
});

const originalSelection = {
  conversation: { id: "original-interview", version: 1 },
  execution: { id: "realtime", version: 1 },
};

type Selection = typeof originalSelection;

const goodbyeSelection = {
  conversation: { id: "goodbye-interview", version: 1 },
  execution: { id: "realtime", version: 1 },
};

const questionsSelection = {
  conversation: { id: "questions-interview", version: 1 },
  execution: { id: "realtime", version: 1 },
};

/** Instructions no model receives: this suite never reaches a provider. */
const originalInput = (durationMs = 300_000) =>
  createInterviewConversationInput("<interview instructions>", "<finish description>", durationMs);

const controller = (runId: string, operation = "") =>
  `https://runtime.test/_runtime/controllers/${runId}${operation === "" ? "" : `/${operation}`}`;

async function post<Body>(runId: string, operation: string, body: Body) {
  return platform.dispatchFetch(controller(runId, operation), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Runtime-Application": "lab" },
    body: JSON.stringify(body),
  });
}

async function probe(runId: string, path: string, init?: RequestInit) {
  return platform.dispatchFetch(
    `https://runtime.test/probe/${path}${path.includes("?") ? "&" : "?"}run=${runId}`,
    init,
  );
}

const commandSchema = loose({
  type: Schema.String,
  event_id: Schema.String.pipe(Schema.optional),
  response_id: Schema.String.pipe(Schema.optional),
  session: Schema.Unknown.pipe(Schema.optional),
  response: loose({
    metadata: loose({ runtime_operation_id: Schema.String }).pipe(Schema.optional),
    instructions: Schema.String.pipe(Schema.optional),
  }).pipe(Schema.optional),
  item: loose({ call_id: Schema.String }).pipe(Schema.optional),
});

const evidenceSchema = Schema.Struct({
  commands: Schema.Array(commandSchema),
  sides: Schema.Number,
  /** The reason of each close the Runtime asked of a side connection, in order. */
  closes: Schema.Array(Schema.String),
  /** Whether the side connection of a Run named `late-side` waits for the test to open it. */
  sideAwaited: Schema.Boolean,
  calls: Schema.Array(
    Schema.Struct({
      instructions: Schema.Unknown,
      tools: Schema.Array(Schema.String),
      turnDetection: Schema.Unknown,
      transcription: Schema.Unknown,
    }),
  ),
  hangups: Schema.Array(Schema.String),
  writes: Schema.Array(Schema.Number),
  readiness: Schema.Array(Schema.Unknown),
  tasks: Schema.Array(
    Schema.Struct({ kind: Schema.String, input: Schema.Unknown, state: Schema.String }),
  ),
  deliveries: Schema.Array(
    Schema.Struct({
      callback: Schema.String,
      body: Schema.Record(Schema.String, Schema.Unknown),
      at: Schema.Number,
    }),
  ),
  /** Each record the Run recorded, as the log was given it, from every life of its object. */
  recorded: Schema.Array(
    Schema.Struct({ at: Schema.Number, kind: Schema.String, payload: Schema.String }),
  ),
  alarmAt: Schema.Number.pipe(Schema.NullOr),
});

async function evidence(runId: string) {
  return evidenceSchema.pipe(read)(await (await probe(runId, "evidence")).json());
}

/** The bytes of each write the store made for the Run: the evidence's `writes`, read alone. */
async function storeWrites(runId: string) {
  return Schema.Array(Schema.Int).pipe(read)(await (await probe(runId, "writes")).json());
}

const sideSchema = Schema.Struct({
  commands: Schema.Array(commandSchema),
  /** OpenAI's events the Runtime has taken in from its latest side connection. */
  takenIn: Schema.Int,
  /** Whether the Runtime still reads that connection. */
  open: Schema.Boolean,
});

/**
 * How long the Runtime may take in none of the events still waiting for it before `settle` fails.
 * The wait itself grows with the events sent; this bounds only a Runtime that stopped reading.
 */
const stallMs = 5_000;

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
    profile: "realtime-v1",
    selection,
    connection: { exchangeId: `exchange-${runId}`, input: { sdp: "v=0\r\n" } },
    execution: { agentInput },
    startupExpiresAt: now + 30_000,
    deliveryTarget: { integration: "lab", context: { runId } },
  };
}

/**
 * OpenAI's side of the side connection, as the test process plays it: it answers each command
 * as OpenAI does (acknowledging session updates, creating the replies asked for, cancelling,
 * clearing and committing), and sends the events a scenario speaks.
 */
class OpenAi {
  readonly #runId: string;
  readonly #socket: PlatformSocket;
  /** Every server event sent, with the id OpenAI gives each, in order. */
  readonly #sent: { type: string; eventId: string }[] = [];
  #answered = 0;
  #responses = 0;
  #calls = 0;
  constructor(runId: string, socket: PlatformSocket) {
    this.#runId = runId;
    this.#socket = socket;
  }
  static async connect(runId: string): Promise<OpenAi> {
    await expect.poll(async () => (await evidence(runId)).sides).toBe(1);
    const response = await probe(runId, "provider", { headers: { Upgrade: "websocket" } });
    const socket = response.webSocket;

    if (socket === null) throw new Error("no provider socket");
    socket.accept();
    openSockets.push(socket);

    return new OpenAi(runId, socket);
  }
  /** Sends server events, each with its own id unless it names one, as OpenAI gives them. */
  send(...events: readonly Readonly<Record<string, unknown>>[]): string[] {
    return events.map((event) => {
      const numbered = { event_id: `event_${String(this.#sent.length + 1)}`, ...event };
      const eventId = String(numbered.event_id);
      this.#sent.push({ type: String(event.type), eventId });
      this.#socket.send(JSON.stringify(numbered));

      return eventId;
    });
  }
  sent(): readonly Readonly<{ type: string; eventId: string }>[] {
    return [...this.#sent];
  }
  /**
   * Answers every command sent since the last answer, until the Runtime has taken in every event
   * sent to it and Carry out sends nothing more.
   */
  async settle() {
    for (let round = 0; round < 20; round += 1) {
      const { commands } = await this.takenIn();

      if (commands.length === this.#answered) return;

      for (const command of commands.slice(this.#answered)) this.#answer(command);
      this.#answered = commands.length;
    }
  }
  /**
   * Waits until the Runtime has taken in every event sent, or no longer reads the connection, and
   * answers nothing; returns the commands the Runtime has sent. The wait ends on the Runtime's
   * count, so a loaded machine only makes it longer; it fails when the Runtime takes in none of
   * the waiting events for `stallMs`.
   */
  async takenIn() {
    let progress = { takenIn: -1, at: performance.now() };

    for (;;) {
      const sent = this.#sent.length;

      const side = sideSchema.pipe(read)(
        await (await probe(this.#runId, `side?sent=${String(sent)}`)).json(),
      );

      if (!side.open || side.takenIn >= sent) return side;

      if (side.takenIn > progress.takenIn)
        progress = { takenIn: side.takenIn, at: performance.now() };
      else if (performance.now() - progress.at > stallMs)
        throw new Error(
          `the Runtime took in ${String(side.takenIn)} of ${String(sent)} events, then none for ${String(stallMs)} ms`,
        );
    }
  }
  #answer(command: (typeof commandSchema)["Type"]) {
    switch (command.type) {
      case "session.update":
        this.send({
          type: "session.updated",
          event_id: `ack-${command.event_id ?? ""}`,
          session: command.session,
        });

        return;
      case "response.create": {
        this.#responses += 1;
        this.send({
          type: "response.created",
          response: {
            id: `resp-${String(this.#responses)}`,
            metadata: command.response?.metadata ?? null,
          },
        });

        return;
      }

      case "response.cancel":
        this.send({
          type: "response.done",
          response: { id: command.response_id, status: "cancelled", usage: usage() },
        });

        return;
      case "input_audio_buffer.commit":
        this.send({
          type: "error",
          error: { event_id: command.event_id, code: "input_audio_buffer_commit_empty" },
        });

        return;
      case "input_audio_buffer.clear":
        this.send({ type: "input_audio_buffer.cleared" });

        return;
      case "output_audio_buffer.clear":
        this.send({ type: "output_audio_buffer.cleared" });

        return;
    }
  }
  latest() {
    return `resp-${String(this.#responses)}`;
  }
  /** A reply speaks, ends and plays to its end. */
  reply(responseId: string, words: string) {
    this.speak(responseId, words);
    this.finish(responseId, words);
    this.send({ type: "output_audio_buffer.stopped", response_id: responseId });
  }
  speak(responseId: string, words: string) {
    this.send(
      { type: "response.output_audio_transcript.delta", response_id: responseId, delta: words },
      { type: "output_audio_buffer.started", response_id: responseId },
    );
  }
  finish(responseId: string, words: string) {
    this.send(
      { type: "response.output_audio_transcript.done", response_id: responseId, transcript: words },
      { type: "response.done", response: { id: responseId, status: "completed", usage: usage() } },
    );
  }
  call(responseId: string, name: string) {
    this.#calls += 1;
    const callId = `call-${String(this.#calls)}`;
    this.send({
      type: "response.function_call_arguments.done",
      response_id: responseId,
      call_id: callId,
      name,
      arguments: "{}",
    });

    return callId;
  }
  /** The participant answers: OpenAI commits the item, starts a reply and transcribes it. */
  turn(itemId: string, text: string) {
    this.send(
      { type: "input_audio_buffer.speech_started", item_id: itemId },
      { type: "input_audio_buffer.speech_stopped", item_id: itemId },
      { type: "input_audio_buffer.committed", item_id: itemId },
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: itemId,
        content_index: 0,
        transcript: text,
        usage: transcriptionUsage(),
      },
    );
  }
  close() {
    this.#socket.close();
  }
  /** Answers the commands sent so far, once, and nothing they lead to. */
  async answerSent() {
    const { commands } = await evidence(this.#runId);

    for (const command of commands.slice(this.#answered)) this.#answer(command);
    this.#answered = commands.length;
  }
}

/** OpenAI's account of a reply's tokens, in the form its decoder accepts: 10 output tokens. */
function usage() {
  return {
    total_tokens: 30,
    input_tokens: 20,
    output_tokens: 10,
    input_token_details: {
      text_tokens: 10,
      audio_tokens: 10,
      image_tokens: 0,
      cached_tokens: 0,
      cached_tokens_details: { text_tokens: 0, audio_tokens: 0, image_tokens: 0 },
    },
    output_token_details: { text_tokens: 4, audio_tokens: 6 },
  };
}

function transcriptionUsage() {
  return {
    type: "tokens",
    total_tokens: 12,
    input_tokens: 10,
    output_tokens: 2,
    input_token_details: { text_tokens: 0, audio_tokens: 10 },
  };
}

type StreamEvent = Readonly<{ name: string; payload: Readonly<Record<string, unknown>> }>;

/** The browser's events, from its stream's text. */
function readEvents(text: string): readonly StreamEvent[] {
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

/** The browser's event stream, read to its end: it closes once the Run has completed. */
function openEvents(runId: string): Promise<string> {
  const stream = platform
    .dispatchFetch(`${controller(runId, "events")}?durationMs=60000`)
    .then((response) => {
      // Locked as it arrives, so the garbage collector cannot cancel it (see openStreams).
      const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
        response.body?.getReader();

      if (reader === undefined) throw new Error("the event stream has no body");

      return reader;
    });

  openStreams.push(stream);

  const text = stream.then(async (reader) => {
    const decoder = new TextDecoder();
    let read = "";

    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
      read += decoder.decode(chunk.value, { stream: true });

    return read + decoder.decode();
  });

  // A test that never reads its stream leaves it to afterEach; only a reading test sees a failure.
  text.catch(() => undefined);

  return text;
}

/** Start, the call connected and browser audio ready: the Run is live and its opening asked. */
async function goLive<Input>(
  runId: string,
  selection: Selection,
  agentInput: Input,
  diagnosticsContext?: RuntimeDiagnosticsContext,
  language?: RuntimeLanguage,
  executionSettings?: RealtimeExecutionSettings,
) {
  const started = await post(runId, "connection", {
    ...startBody(runId, selection, agentInput),
    diagnosticsContext,
    language,
    executionSettings,
  });

  expect(started.status).toBe(200);
  // Read at once, as the event stream is: an unread body can be cancelled before a test reads it.
  const accepted: unknown = await started.json();
  const openai = await OpenAi.connect(runId);
  const events = openEvents(runId);
  await expect.poll(async () => (await state(runId)).phase).toBe("starting");
  await post(runId, "media-ready", { runId });
  await expect.poll(async () => (await state(runId)).phase).toBe("live");
  await openai.settle();

  return { openai, events, accepted };
}

/**
 * Ending's operations answered: the Run ends. OpenAI keeps answering until then: the hang-up, and
 * any of Ending's steps that follows it, run after the Runtime took in the last answer, so the
 * phase can still read `ending` when `settle` returns. Every event sent before is taken in by
 * `settle`, whatever their number; the bound covers only those last steps on a loaded machine.
 */
async function settleEnding(runId: string, openai: OpenAi) {
  await expect
    .poll(
      async () => {
        await openai.settle();

        return (await state(runId)).phase;
      },
      { timeout: 10_000 },
    )
    .toBe("ended");
}

const providerEventTypes = (events: readonly StreamEvent[]) =>
  events.flatMap(({ name, payload }) => (name === "session.provider_event" ? [payload.type] : []));

const runtimeEvents = (events: readonly StreamEvent[]) =>
  events.flatMap(({ name, payload }) => {
    if (name === "session.provider_event") return [];

    if (name === "runtime.conversation_state")
      return [
        payload.phase === "closing"
          ? { name, phase: payload.phase, farewell: payload.farewell }
          : { name, phase: payload.phase, step: payload.step },
      ];

    if (name === "runtime.ending")
      return [
        {
          name,
          endReason: payload.endReason,
          strategy: payload.strategy,
          source: payload.source,
        },
      ];

    if (name === "runtime.controller_completed") return [{ name, completion: payload.completion }];

    return [{ name }];
  });

describe("E0 · Realtime · the host on workerd", () => {
  it("E0 · Realtime · a Start is accepted with OpenAI's answer, and the Run goes live once the call connected and browser audio is ready", async () => {
    const runId = "host-e0";
    await setClock(runId, now);
    const { openai, accepted, events } = await goLive(runId, originalSelection, originalInput());

    expect(accepted).toMatchObject({
      runId,
      exchangeId: `exchange-${runId}`,
      acceptance: "accepted",
      reply: { sdp: "answer-sdp" },
      diagnostics: { sessionId: "rtc_host_e0" },
    });

    // A Start repeated for the same exchange, as after a lost reply, gets the same answer and
    // its diagnostics, which the Lab page reads, and creates no second call.
    const repeated = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect({ status: repeated.status, body: await repeated.json() }).toEqual({
      status: 200,
      body: accepted,
    });
    const { calls, commands, readiness } = await evidence(runId);
    // The call is created with the session the first view sets up, transcribing the
    // participant in English and ending turns with low eagerness, since the Start chooses
    // neither.
    expect(calls).toEqual([
      {
        instructions: { kind: "literal", text: "<interview instructions>" },
        tools: ["finish_interview"],
        turnDetection: {
          type: "semantic_vad",
          eagerness: "low",
          createResponse: true,
          interruptResponse: false,
        },
        transcription: { model: "gpt-4o-mini-transcribe", language: "en" },
      },
    ]);
    // The opening is asked for only once the Run is live.
    expect(commands.map(({ type }) => type)).toEqual(["response.create"]);
    expect(readiness).toEqual([{ runId, liveAt: now }]);

    openai.reply(openai.latest(), "<opening>");
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    const stream = readEvents(await events);
    expect(providerEventTypes(stream)).toEqual(
      expect.arrayContaining([
        "response.created",
        "output_audio_buffer.started",
        "output_audio_buffer.stopped",
      ]),
    );
    expect(runtimeEvents(stream)).toEqual([
      { name: "session.connected" },
      { name: "runtime.conversation_state", phase: "live", step: "interviewing" },
      // Package 7 tells the browser of its opening's dispatch once the Run is live, with the
      // command's type and id (measured at 2332efbb, #1170).
      { name: "session.control_sent" },
      {
        name: "runtime.ending",
        endReason: "participant_stopped",
        strategy: "hard_stop",
        source: "browser_request",
      },
      { name: "session.closed" },
      {
        name: "runtime.controller_completed",
        completion: { runId, outcome: "ended", endReason: "participant_stopped", warnings: [] },
      },
    ]);
    expect(stream.find(({ name }) => name === "session.control_sent")?.payload).toEqual({
      event: "session.control_sent",
      observedAt: new Date(now).toISOString(),
      runId,
      sessionId: "rtc_host_e0",
      controlType: "response.create",
      eventId: Schema.String.pipe(read)(commands[0]?.event_id),
    });
  });

  it("E0 · Realtime · with browser audio ready before the side connection opens, the Run goes live once it opens and sends its opening through it", async () => {
    const runId = "host-late-side";
    await setClock(runId, now);

    const started = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect(started.status).toBe(200);
    await expect.poll(async () => (await evidence(runId)).sideAwaited).toBe(true);
    const events = openEvents(runId);
    await post(runId, "media-ready", { runId });
    expect((await state(runId)).phase).toBe("starting");

    expect(await (await probe(runId, "open-side")).json()).toEqual({ opened: true });
    const openai = await OpenAi.connect(runId);
    await expect.poll(async () => (await state(runId)).phase).toBe("live");
    await openai.settle();
    expect((await evidence(runId)).commands.map(({ type }) => type)).toEqual(["response.create"]);
    expect((await state(runId)).phase).toBe("live");

    openai.reply(openai.latest(), "<opening>");
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    expect(await state(runId)).toMatchObject({ completion: { endReason: "participant_stopped" } });
    expect(runtimeEvents(readEvents(await events)).map(({ name }) => name)).toEqual([
      "session.connected",
      "runtime.conversation_state",
      "session.control_sent",
      "runtime.ending",
      "session.closed",
      "runtime.controller_completed",
    ]);
  });

  it("E0 · Realtime · a side connection that opens after the Run completed is closed and carries nothing", async () => {
    const runId = "host-late-side-completed";
    await setClock(runId, now);
    await post(runId, "connection", startBody(runId, originalSelection, originalInput()));
    await expect.poll(async () => (await evidence(runId)).sideAwaited).toBe(true);
    await post(runId, "media-ready", { runId });
    await post(runId, "required-stop", { runId, reason: "application_startup_failed" });
    await expect
      .poll(async () => (await state(runId)).completion?.endReason)
      .toBe("runtime_failed");

    expect(await (await probe(runId, "open-side")).json()).toEqual({ opened: true });
    await expect.poll(async () => (await evidence(runId)).closes).toEqual(["run_ended"]);
    expect((await evidence(runId)).commands).toEqual([]);
  });
});

const indexOf = (
  commands: readonly (typeof commandSchema)["Type"][],
  match: (command: (typeof commandSchema)["Type"]) => boolean,
) => commands.findIndex(match);

describe("E1 · Realtime · moves and endings through the host", () => {
  it("E1 · Realtime · next_question answers the call, then the move gives OpenAI the next question and asks for its reply", async () => {
    const runId = "host-e1";
    await setClock(runId, now);

    const { openai, events } = await goLive(
      runId,
      questionsSelection,
      sampleQuestionsInput(["<question 1>", "<question 2>"]),
    );

    const reply = openai.latest();
    openai.speak(reply, "<question 1 asked>");
    const callId = openai.call(reply, "next_question");
    openai.finish(reply, "<question 1 asked>");
    await openai.settle();

    const { commands } = await evidence(runId);

    const answered = indexOf(
      commands,
      (command) => command.type === "conversation.item.create" && command.item?.call_id === callId,
    );

    const moved = indexOf(
      commands,
      (command) =>
        command.type === "session.update" &&
        JSON.stringify(command.session).includes("<question 2>"),
    );

    const asked = commands.findLastIndex((command) => command.type === "response.create");
    expect({ answered: answered >= 0, moved: moved > answered, asked: asked > moved }).toEqual({
      answered: true,
      moved: true,
      asked: true,
    });

    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    expect(
      runtimeEvents(readEvents(await events)).filter(
        ({ name }) => name === "runtime.conversation_state",
      ),
    ).toEqual([
      { name: "runtime.conversation_state", phase: "live", step: "question-1" },
      { name: "runtime.conversation_state", phase: "live", step: "question-2" },
    ]);
  });

  it("D13 · Realtime · once the result froze, one summary gives the Run's passes, every save the store made with its bytes, and the gaps between each procedure's commands", async () => {
    const runId = "host-summary";
    await setClock(runId, now);

    const { openai } = await goLive(
      runId,
      questionsSelection,
      sampleQuestionsInput(["<question 1>", "<question 2>"]),
    );

    const reply = openai.latest();
    openai.speak(reply, "<question 1 asked>");
    openai.call(reply, "next_question");
    openai.finish(reply, "<question 1 asked>");
    await openai.settle();
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);

    const records = await diagnostics(runId);
    const at = records.findIndex(({ type }) => type === "interview.run_summary");

    const summary = Schema.Struct({
      passes: Schema.Number,
      driverMessages: Schema.Number,
      saves: Schema.Number,
      savedBytes: Schema.Number,
      largestSave: Schema.Number,
      alarmRequests: Schema.Number,
      procedureGapCount: Schema.Number,
      procedureGaps: Schema.Array(
        Schema.Struct({ procedure: Schema.String, gapMs: Schema.Number, saves: Schema.Number }),
      ),
    }).pipe(read)(records[at]?.payload);

    const passes = records
      .slice(0, at)
      .filter(({ type }) => type === "interview.pass")
      .map(({ payload }) =>
        Schema.Struct({ wrote: Schema.Boolean, bytes: Schema.Number }).pipe(read)(payload),
      );

    const written = passes.filter((pass) => pass.wrote);

    const started = Schema.Struct({ bytes: Schema.Number }).pipe(read)(
      records.find(({ type }) => type === "interview.started")?.payload,
    );

    const row = async (table: string) =>
      Schema.Array(Schema.Struct({ row: Schema.String })).pipe(read)(
        await (await probe(runId, `row?table=${table}`)).json(),
      )[0]?.row.length ?? 0;

    // Besides the creation and each pass that wrote, Realtime keeps the call OpenAI named and the
    // answered Start, one save each.
    const kept = [await row("interview_call"), await row("interview_start")];

    // The opening's reply is the first procedure, the move the second.
    const moveCommands = (await evidence(runId)).commands.filter((command) =>
      command.event_id?.startsWith("move-2."),
    );

    expect({
      passes: summary.passes,
      saves: summary.saves,
      savedBytes: summary.savedBytes,
      largestSave: summary.largestSave,
      moveGaps: summary.procedureGaps.filter(({ procedure }) => procedure === "move-2").length,
      listed: summary.procedureGaps.length,
    }).toEqual({
      passes: passes.length,
      saves: written.length + 3,
      savedBytes: [started.bytes, ...written.map((pass) => pass.bytes), ...kept].reduce(
        (sum, bytes) => sum + bytes,
        0,
      ),
      largestSave: Math.max(started.bytes, ...written.map((pass) => pass.bytes), ...kept),
      moveGaps: moveCommands.length - 1,
      listed: summary.procedureGapCount,
    });
    expect(moveCommands.length).toBeGreaterThan(1);
  });

  it("E2 · Realtime · Stop while a question is spoken ends the Run with participant_stopped, cancelling the reply and hanging up that exact call", async () => {
    const runId = "host-e2";
    await setClock(runId, now);
    const { openai, events } = await goLive(runId, originalSelection, originalInput());
    const reply = openai.latest();
    openai.speak(reply, "<question being asked>");
    await openai.settle();

    const stopped = await post(runId, "complete", { runId, endReason: "participant_stopped" });
    expect({ status: stopped.status, body: await stopped.json() }).toMatchObject({
      status: 202,
      body: { accepted: true, conflict: false },
    });
    await settleEnding(runId, openai);

    const { commands, hangups } = await evidence(runId);
    expect(
      commands.some(
        (command) => command.type === "response.cancel" && command.response_id === reply,
      ),
    ).toBe(true);
    expect(hangups).toEqual(["rtc_host_e2"]);
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "participant_stopped" },
    });
    expect(
      runtimeEvents(readEvents(await events)).find(({ name }) => name === "runtime.ending"),
    ).toEqual({
      name: "runtime.ending",
      endReason: "participant_stopped",
      strategy: "hard_stop",
      source: "browser_request",
    });
  });

  it("E3 · D5 · Realtime · the time limit while a question is spoken closes Goodbye, shown as goodbye: the question plays to its end, then its sentence, and the Run ends with timebox_reached", async () => {
    const runId = "host-e3";
    await setClock(runId, now);

    const { openai, events } = await goLive(
      runId,
      goodbyeSelection,
      sampleGoodbyeInput({ interviewingDurationMs: 10_000 }),
    );

    const question = openai.latest();
    openai.speak(question, "<question being asked>");
    await openai.settle();

    await advance(runId, 10_000);
    await openai.settle();

    const closingRequests = async () =>
      (await evidence(runId)).commands.filter(
        (command) =>
          command.type === "response.create" &&
          command.response?.instructions?.includes(sampleClosingSentence) === true,
      );

    // Nothing cuts the question: the sentence waits for it to play to its end.
    expect((await evidence(runId)).commands.map(({ type }) => type)).not.toContain(
      "response.cancel",
    );
    expect(await closingRequests()).toEqual([]);
    openai.finish(question, "<question being asked>");
    openai.send({ type: "output_audio_buffer.stopped", response_id: question });
    await openai.settle();
    expect(await closingRequests()).toHaveLength(1);
    openai.reply(openai.latest(), sampleClosingSentence);
    await openai.settle();
    await advance(runId, 2_000);
    await settleEnding(runId, openai);

    const stream = runtimeEvents(readEvents(await events));
    expect(stream.filter(({ name }) => name === "runtime.conversation_state")).toEqual([
      { name: "runtime.conversation_state", phase: "live", step: "interviewing" },
      { name: "runtime.conversation_state", phase: "closing", farewell: true },
    ]);
    expect(stream.find(({ name }) => name === "runtime.ending")).toEqual({
      name: "runtime.ending",
      endReason: "timebox_reached",
      strategy: "graceful_agent_completion",
      source: "timebox_alarm",
    });
    expect((await state(runId)).completion).toMatchObject({
      endReason: "timebox_reached",
      warnings: [],
    });
  });

  it("E5 · Realtime · finish_interview closes Original with no farewell; the reply plays out, then the margin, then the end", async () => {
    const runId = "host-e5";
    await setClock(runId, now);
    const { openai, events } = await goLive(runId, originalSelection, originalInput());
    const reply = openai.latest();
    openai.speak(reply, "<thanks>");
    openai.call(reply, "finish_interview");
    openai.finish(reply, "<thanks>");
    await openai.settle();
    expect((await state(runId)).phase).toBe("closing");

    openai.send({ type: "output_audio_buffer.stopped", response_id: reply });
    await openai.settle();
    await advance(runId, 2_000);
    await settleEnding(runId, openai);

    const stream = runtimeEvents(readEvents(await events));
    expect(stream.filter(({ name }) => name === "runtime.conversation_state")).toEqual([
      { name: "runtime.conversation_state", phase: "live", step: "interviewing" },
      { name: "runtime.conversation_state", phase: "closing", farewell: false },
    ]);
    expect(stream.find(({ name }) => name === "runtime.ending")).toEqual({
      name: "runtime.ending",
      endReason: "agent_requested_end",
      strategy: "graceful_agent_completion",
      source: "agent_completion",
    });
    // The call's record names the same positions as the live events (#1257); Original records
    // no Conversation transition.
    const records = await diagnosticRecords(runId);
    expect(
      records
        .filter(({ type }) => type === "runtime.tool_call_handled")
        .map(({ payloadJson }) => runtimeToolCallPayloadSchema.pipe(read)(JSON.parse(payloadJson))),
    ).toEqual([
      expect.objectContaining({
        toolName: "finish_interview",
        responseId: reply,
        state: { phase: "live", step: "interviewing" },
        outcome: "transitioned",
        to: { phase: "closing", farewell: false },
      }),
    ]);
    expect(records.filter(({ type }) => type === "conversation.transition")).toEqual([]);
  });
});

/**
 * The Runtime restarts: every in-memory thing is lost, the stored Run stays. A test that restarts
 * it is given 15 seconds: besides its own steps, it waits for a new workerd process to start,
 * which a loaded machine slows past the default 5.
 */
async function restartRuntime() {
  await platform.dispose();
  platform = await createPlatform();
}

/**
 * Every record the Run recorded, in the order recorded, as the log was given it: its kind and its
 * payload's JSON. The test keeps them whether the log is on or off.
 */
async function diagnosticRecords(runId: string) {
  return (await evidence(runId)).recorded.map(({ at, kind, payload }) => ({
    observedAt: at,
    type: kind,
    payloadJson: payload,
  }));
}

/** Every row the local Runtime's `/diagnostics` route answers for the Run, page by page. */
async function routeRows(runId: string) {
  const rows: DiagnosticRow[] = [];

  for (let cursor = 0; ;) {
    const page = diagnosticPageSchema.pipe(read)(
      await (
        await platform.dispatchFetch(`${controller(runId, "diagnostics")}?cursor=${String(cursor)}`)
      ).json(),
    );

    expect(page.runId).toBe(runId);
    rows.push(...page.records);

    if (!page.hasMore) return rows;
    expect(page.cursor).toBe(page.records.at(-1)?.seq);
    cursor = page.cursor;
  }
}

/** Every diagnostic the Run recorded. */
async function diagnostics(runId: string) {
  return (await diagnosticRecords(runId)).map(({ type, payloadJson }) => ({
    type,
    payload: Schema.Record(Schema.String, Schema.Unknown).pipe(read)(JSON.parse(payloadJson)),
  }));
}

describe("D11 · Realtime · the participant's language through the host", () => {
  it("D11 · Realtime · a Start in French creates its call transcribing the participant in French", async () => {
    const runId = "host-language-french";
    await setClock(runId, now);

    const { openai } = await goLive(runId, originalSelection, originalInput(), undefined, "fr");

    expect((await evidence(runId)).calls.map(({ transcription }) => transcription)).toEqual([
      { model: "gpt-4o-mini-transcribe", language: "fr" },
    ]);
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
  });

  it("D11 · Realtime · a Start naming a language Runtime does not offer is refused, naming it, before any call", async () => {
    const answers = [];

    for (const [runId, language] of [
      ["host-language-german", "de"],
      ["host-language-regional", "fr-FR"],
      ["host-language-number", 42],
    ] as const) {
      await setClock(runId, now);

      const refused = await post(runId, "connection", {
        ...startBody(runId, originalSelection, originalInput()),
        language,
      });

      answers.push({
        status: refused.status,
        error: Schema.Struct({ error: Schema.String }).pipe(read)(await refused.json()).error,
        calls: (await evidence(runId)).calls,
      });
    }

    expect(answers).toEqual([
      { status: 400, error: "unsupported_language:de", calls: [] },
      { status: 400, error: "unsupported_language:fr-FR", calls: [] },
      { status: 400, error: "invalid_language", calls: [] },
    ]);
  });
});

describe("D11 · Realtime · the turn detection's eagerness through the host", () => {
  it("D11 · Realtime · a Start that chooses its eagerness creates its call with it, not the default", async () => {
    const turnDetections = [];

    for (const eagerness of ["medium", "high"] as const) {
      const runId = `host-eagerness-${eagerness}`;
      await setClock(runId, now);

      const { openai } = await goLive(
        runId,
        originalSelection,
        originalInput(),
        undefined,
        undefined,
        {
          model: "gpt-realtime-2.1",
          voice: "marin",
          speed: 1,
          inputNoiseReduction: "far_field",
          semanticVadEagerness: eagerness,
          maxOutputTokens: 700,
          truncation: "auto",
        },
      );

      turnDetections.push((await evidence(runId)).calls.map(({ turnDetection }) => turnDetection));
      await post(runId, "complete", { runId, endReason: "participant_stopped" });
      await settleEnding(runId, openai);
    }

    expect(turnDetections).toEqual([
      [
        {
          type: "semantic_vad",
          eagerness: "medium",
          createResponse: true,
          interruptResponse: false,
        },
      ],
      [{ type: "semantic_vad", eagerness: "high", createResponse: true, interruptResponse: false }],
    ]);
  });
});

describe("E1 · Realtime · the voice Gate's test options through the host", () => {
  it("E1 · D17 · Realtime · under the Gate's options OpenAI is offered no tools and starts no reply of its own in question 1; question 1's answer gets the supplied next_question, which OpenAI is never answered for, and the move asks for question 2", async () => {
    const runId = "host-gate-questions";
    await setClock(runId, now);

    const { openai } = await goLive(
      runId,
      questionsSelection,
      sampleQuestionsInput(["<question 1>", "<question 2>"]),
    );

    const { calls } = await evidence(runId);
    expect(calls).toEqual([
      {
        instructions: { kind: "literal", text: "<question 1>" },
        tools: [],
        turnDetection: {
          type: "semantic_vad",
          eagerness: "low",
          createResponse: false,
          interruptResponse: false,
        },
        transcription: { model: "gpt-4o-mini-transcribe", language: "en" },
      },
    ]);
    openai.reply(openai.latest(), "<question 1 asked>");
    await openai.settle();
    const before = (await evidence(runId)).commands.length;
    openai.turn("item-1", "<answer 1>");
    await openai.settle();

    const after = (await evidence(runId)).commands.slice(before);

    const sessions = after
      .filter(({ type }) => type === "session.update")
      .map(({ session }) => loose({ instructions: Schema.String }).pipe(read)(session));

    // OpenAI gets neither an answer to the supplied call nor a cancel of the supplied reply.
    expect(after.map(({ type }) => type)).not.toContain("conversation.item.create");
    expect(after.map(({ type }) => type)).not.toContain("response.cancel");
    expect(sessions.map(({ instructions }) => instructions)).toContain("<question 2>");

    for (const session of sessions) {
      expect(session).not.toHaveProperty("tool_choice");
      expect(session.tools ?? []).toEqual([]);
    }

    const moved = indexOf(
      after,
      (command) =>
        command.type === "session.update" &&
        JSON.stringify(command.session).includes("<question 2>"),
    );

    expect(indexOf(after, ({ type }) => type === "response.create")).toBeGreaterThan(moved);

    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);

    const records = await diagnosticRecords(runId);

    const payloads = (type: string) =>
      records
        .filter((record) => record.type === type)
        .map(({ payloadJson }) => Schema.Json.pipe(read)(JSON.parse(payloadJson)));

    expect(payloads("gate.test_options")).toEqual([
      { noTools: true, suppliedReply: "next_question" },
    ]);
    expect(payloads("realtime.reply_supplied")).toEqual([
      expect.objectContaining({ toolName: "next_question" }),
    ]);
    expect(payloads("conversation.transition")).toEqual([
      {
        from: { phase: "live", step: "question-1" },
        to: { phase: "live", step: "question-2" },
        questionIndex: 1,
      },
      {
        from: { phase: "live", step: "question-2" },
        to: { phase: "ending" },
        questionIndex: 1,
      },
    ]);
  });

  it("E1 · Realtime · under the Gate's options an Original Run records no supplied reply, and OpenAI starts its replies itself", async () => {
    const runId = "host-gate-original";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    expect(
      (await evidence(runId)).calls.map(({ tools, turnDetection }) => ({
        tools,
        createResponse: Schema.Struct({ createResponse: Schema.Boolean }).pipe(read)(turnDetection)
          .createResponse,
      })),
    ).toEqual([{ tools: [], createResponse: true }]);
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);

    expect(
      (await diagnosticRecords(runId))
        .filter((record) => record.type === "gate.test_options")
        .map(({ payloadJson }) => Schema.Json.pipe(read)(JSON.parse(payloadJson))),
    ).toEqual([{ noTools: true, suppliedReply: null }]);
  });
});

describe("D14 · Realtime · a Run package 7 stored before the switch-over", () => {
  it("D14 · Realtime · a Run package 7 left live in the object is ended on waking, never resumed: its tables go, its call is hung up, and no Start is accepted for its run id", async () => {
    const runId = "host-package7";
    await setClock(runId, now);

    const seeded = await probe(runId, "package7", {
      method: "POST",
      body: JSON.stringify({ runId, phase: "live", sessionId: "rtc_package7" }),
    });

    expect(await seeded.json()).toEqual([
      "runtime_acceptance_fence",
      "runtime_controller_events",
      "runtime_controller_state",
    ]);

    await restartRuntime();
    await setClock(runId, now + 1_000);
    const answered = await platform.dispatchFetch(controller(runId));
    expect({ status: answered.status, body: await answered.json() }).toEqual({
      status: 404,
      body: { error: "runtime_controller_not_started" },
    });
    expect(await (await probe(runId, "package7")).json()).toEqual([]);
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_package7"]);

    const started = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect(await started.json()).toMatchObject({
      acceptance: "not_accepted",
      error: "runtime_start_not_accepted",
    });
    expect((await evidence(runId)).calls).toEqual([]);
  }, 15_000);

  it("D14 · Realtime · a Run package 7 stored before #982, which #983's class rename kept in the object, is ended on waking: its tables go, its call is hung up, and no Start is accepted for its run id", async () => {
    // #983 renamed the Durable Object class instead of deleting its state (#1164), so a Run
    // stored before #982 names its provider session provider_call_id.
    const runId = "host-package7-before-982";
    await setClock(runId, now);
    await probe(runId, "package7", {
      method: "POST",
      body: JSON.stringify({ runId, phase: "live", sessionId: "rtc_before_982", before982: true }),
    });

    await restartRuntime();
    await setClock(runId, now + 1_000);
    expect(await (await probe(runId, "package7")).json()).toEqual([]);
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_before_982"]);

    const started = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect(await started.json()).toMatchObject({
      acceptance: "not_accepted",
      error: "runtime_start_not_accepted",
    });
    expect((await evidence(runId)).calls).toEqual([]);
  }, 15_000);

  it("D14 · Realtime · a Run package 7 had already ended is cleared on waking and no call is hung up", async () => {
    const runId = "host-package7-ended";
    await setClock(runId, now);
    await probe(runId, "package7", {
      method: "POST",
      body: JSON.stringify({ runId, phase: "ended", sessionId: "rtc_package7_ended" }),
    });

    await restartRuntime();
    await setClock(runId, now + 1_000);
    expect(await (await probe(runId, "package7")).json()).toEqual([]);
    expect((await evidence(runId)).hangups).toEqual([]);
  }, 15_000);
});

describe("E6 · Realtime · restarts and storage", () => {
  it("E6 · Realtime · a restart while live ends the Run with runtime_failed and hangs up that exact call", async () => {
    const runId = "host-e6";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    openai.reply(openai.latest(), "<opening>");
    await openai.settle();

    await restartRuntime();
    await setClock(runId, now + 1_000);
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_host_e6"]);
  }, 15_000);

  it("E6 · Realtime · a restart while the execution is still connecting hangs up the call created before it", async () => {
    const runId = "host-connecting";
    await setClock(runId, now);

    const started = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect(started.status).toBe(200);

    await restartRuntime();
    await setClock(runId, now + 1_000);
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_host_connecting"]);
  }, 15_000);

  it("D12 · Realtime · a side connection lost while live ends the Run as runtime_failed, with no reconnection, and the call is hung up", async () => {
    const runId = "host-lost";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    openai.reply(openai.latest(), "<opening>");
    await openai.settle();

    openai.close();
    await expect.poll(async () => (await state(runId)).phase).toBe("ended");
    expect(await state(runId)).toMatchObject({ completion: { endReason: "runtime_failed" } });
    const after = await evidence(runId);
    expect({ sides: after.sides, hangups: after.hangups }).toEqual({
      sides: 1,
      hangups: ["rtc_host_lost"],
    });
  });

  /**
   * Package 7, measured at 87e5b04c through its durable Realtime host with a controlled side
   * connection (#1154): a reply OpenAI fails on its own while live records `runtime.live_degraded`
   * as a session message naming the reply's status; Goodbye's closing reply that OpenAI cancels or
   * fails after its audio began records none, and the interview is interrupted, the reason kept,
   * with `closing_response_failed` then `post_end_output_leaked`; Original's failed finishing reply
   * records none either. These Runs' Starts name no diagnostics context, which the records would
   * otherwise begin with (#1156).
   */
  it("D12 · D22 · Realtime · a reply OpenAI fails on its own while live records package 7's live degradation; a Goodbye closing reply it cancels or fails, or Original's finishing reply it fails, records none, and the closing reply's failure interrupts the interview with package 7's warnings", async () => {
    const degradations = async (runId: string) =>
      (await diagnostics(runId)).filter(({ type }) => type === "runtime.live_degraded");

    const live = "host-reply-failed";
    await setClock(live, now);
    const opened = await goLive(live, originalSelection, originalInput());
    opened.openai.reply(opened.openai.latest(), "<question>");
    opened.openai.turn("item-1", "<answer>");
    await opened.openai.settle();
    const reply = opened.openai.latest();
    opened.openai.speak(reply, "<half a reply>");
    opened.openai.send({ type: "response.done", response: { id: reply, status: "failed" } });
    await settleEnding(live, opened.openai);
    expect(await degradations(live)).toEqual([
      {
        type: "runtime.live_degraded",
        payload: {
          source: "runtime_controller",
          errorText: "interviewer_response_failed",
          degradationKind: "session_message",
          sessionId: "rtc_host_reply_failed",
        },
      },
    ]);

    const closings = [];

    for (const status of ["cancelled", "failed"] as const) {
      const runId = `host-closing-${status}`;
      await setClock(runId, now);
      const { openai } = await goLive(runId, goodbyeSelection, sampleGoodbyeInput());
      openai.reply(openai.latest(), "<question>");
      openai.turn("item-1", "<answer>");
      await openai.settle();
      const answered = openai.latest();
      openai.call(answered, "finish_interview");
      openai.finish(answered, "");
      await openai.settle();
      const closing = openai.latest();
      openai.speak(closing, sampleClosingSentence);
      openai.send(
        {
          type: "response.output_audio_transcript.done",
          response_id: closing,
          transcript: sampleClosingSentence,
        },
        { type: "response.done", response: { id: closing, status } },
      );
      await settleEnding(runId, openai);
      await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");

      const result = (await attemptsAfterFreeze(runId)).find(({ callback }) =>
        isCompletion(callback),
      );

      closings.push({
        status,
        outcome: loose({ outcome: Schema.String }).pipe(read)(result?.body).outcome,
        completion: (await state(runId)).completion,
        degradations: await degradations(runId),
      });
    }

    const interrupted = {
      outcome: "interrupted",
      completion: {
        endReason: "agent_requested_end",
        warnings: ["closing_response_failed", "post_end_output_leaked"],
      },
      degradations: [],
    };

    expect(closings).toMatchObject([
      { status: "cancelled", ...interrupted },
      { status: "failed", ...interrupted },
    ]);

    // Original's finishing reply that OpenAI fails on its own records none either.
    const finishing = "host-finishing-failed";
    await setClock(finishing, now);
    const original = await goLive(finishing, originalSelection, originalInput());
    const last = original.openai.latest();
    original.openai.speak(last, "<thanks>");
    original.openai.call(last, "finish_interview");
    await original.openai.settle();
    original.openai.send({ type: "response.done", response: { id: last, status: "failed" } });
    await settleEnding(finishing, original.openai);
    expect({
      completion: (await state(finishing)).completion,
      degradations: await degradations(finishing),
    }).toMatchObject({
      completion: {
        endReason: "agent_requested_end",
        warnings: ["agent_output_not_fully_delivered"],
      },
      degradations: [],
    });
  });

  it("D31 · Realtime · a pass whose write fails sends none of its commands, and the Run ends through the restart path", async () => {
    const runId = "host-write";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    const reply = openai.latest();
    openai.speak(reply, "<question being asked>");
    await openai.settle();
    const before = (await evidence(runId)).commands.length;

    await probe(runId, "fail-next-write");
    // Stop's pass would cancel the reply and settle the answer: its write fails first.
    await post(runId, "complete", { runId, endReason: "participant_stopped" });

    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    expect((await evidence(runId)).commands.slice(before)).toEqual([]);
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_host_write"]);
  });

  it("D30 · Realtime · a stored row of an unknown version ends the Run as runtime_failed, with a diagnostic naming it", async () => {
    const runId = "host-version";
    await setClock(runId, now);
    await goLive(runId, originalSelection, originalInput());

    const [row] = Schema.Array(Schema.Struct({ row: Schema.String })).pipe(read)(
      await (await probe(runId, "row?table=interview_lifecycle")).json(),
    );

    await probe(runId, "row?table=interview_lifecycle", {
      method: "POST",
      body: (row?.row ?? "").replace('"version":8', '"version":99'),
    });

    await restartRuntime();
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });

    const [undecodable] = (await diagnostics(runId)).filter(
      ({ type }) => type === "interview.stored_state_undecodable",
    );

    expect(undecodable?.payload).toMatchObject({ kind: "lifecycle", version: "99" });
    expect(undecodable?.payload.reason).toEqual(expect.stringContaining("version"));
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_host_version"]);
  }, 15_000);

  it("D13 · Realtime · over a long interview each pass writes once, and the bytes per pass stay flat as turns accumulate", async () => {
    const runId = "host-long";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    openai.reply(openai.latest(), "<opening question>");
    await openai.settle();
    const turnWrites: number[][] = [];
    // Once settled, a turn's writes are all made: each turn's slice starts where the last ended.
    let before = (await storeWrites(runId)).length;

    for (let turn = 1; turn <= 40; turn += 1) {
      openai.turn(`item-${String(turn)}`, "<an answer of the same length>");
      // OpenAI's turn detection starts the reply on its own (automatic replies).
      openai.send({
        type: "response.created",
        response: { id: `auto-${String(turn).padStart(2, "0")}`, metadata: null },
      });
      openai.reply(`auto-${String(turn).padStart(2, "0")}`, "<a follow-up of the same length>");
      await openai.settle();
      const writes = await storeWrites(runId);
      turnWrites.push(writes.slice(before));
      before = writes.length;
    }

    const largest = (turns: readonly number[][]) => Math.max(...turns.flat());
    expect(largest(turnWrites.slice(-10))).toBeLessThanOrEqual(largest(turnWrites.slice(0, 10)));

    const passes = (await diagnostics(runId))
      .filter(({ type }) => type === "interview.pass")
      .map(({ payload }) => payload);

    expect(passes.filter((pass) => pass.wrote === true).length).toBe(
      (await evidence(runId)).writes.length,
    );
  }, 15_000);
});

describe("D20 · Realtime · presence through the host", () => {
  it("D20 · Realtime · a presence report renews the presence deadline; a malformed one is refused and renews nothing", async () => {
    const runId = "host-presence";
    await setClock(runId, now);
    await goLive(runId, originalSelection, originalInput());

    const graceUntil = async () =>
      Schema.Struct({ presence: Schema.Struct({ graceUntil: Schema.Number }) }).pipe(read)(
        await (await platform.dispatchFetch(controller(runId))).json(),
      ).presence.graceUntil;

    expect(await graceUntil()).toBe(now + 15_000);

    await setClock(runId, now + 5_000);
    const malformed = await post(runId, "presence", { runId, mediaPresent: "yes" });
    expect({ status: malformed.status, body: await malformed.json() }).toEqual({
      status: 400,
      body: { error: "invalid_runtime_presence_request" },
    });
    expect(await graceUntil()).toBe(now - 5_000 + 15_000);

    const renewed = await post(runId, "presence", { runId, mediaPresent: true });
    expect(await renewed.json()).toMatchObject({ accepted: true });
    expect(await graceUntil()).toBe(now + 15_000);
  });
});

describe("D12 · Realtime · a Stop's cause and Product's required stop through the host", () => {
  it("D12 · Realtime · /complete ends a live Run with the end reason it names, and one asking to end as the agent while live changes nothing, as package 7 answers", async () => {
    const runId = "host-stop-cause";
    await setClock(runId, now);
    const { openai, events } = await goLive(runId, originalSelection, originalInput());

    const asAgent = await post(runId, "complete", { runId, endReason: "agent_requested_end" });
    expect({ status: asAgent.status, body: await asAgent.json() }).toMatchObject({
      status: 200,
      body: { accepted: false, conflict: false, state: { phase: "live" } },
    });
    const left = await post(runId, "complete", { runId, endReason: "participant_disconnected" });
    expect(await left.json()).toMatchObject({ accepted: true });
    await settleEnding(runId, openai);

    expect(await state(runId)).toMatchObject({
      completion: { endReason: "participant_disconnected", warnings: [] },
    });
    expect(
      runtimeEvents(readEvents(await events)).find(({ name }) => name === "runtime.ending"),
    ).toEqual({
      name: "runtime.ending",
      endReason: "participant_disconnected",
      strategy: "hard_stop",
      source: "browser_request",
    });
  });

  it("D12 · Realtime · Product's required stop ends an accepted Run as runtime_failed, hanging up its call", async () => {
    const runId = "host-required-stop";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());

    const stopped = await post(runId, "required-stop", {
      runId,
      reason: "application_startup_failed",
    });

    expect(await stopped.json()).toEqual({ runId, accepted: true, acceptance: "accepted" });
    await settleEnding(runId, openai);

    expect(await state(runId)).toMatchObject({
      completion: { outcome: "failed", endReason: "runtime_failed" },
    });
    expect((await evidence(runId)).hangups).toEqual(["rtc_host_required_stop"]);
  });

  it("D12 · Realtime · a required stop for a Run never accepted stores the fence, so a later Start for that run id is refused as not accepted", async () => {
    const runId = "host-fenced";
    await setClock(runId, now);

    const stopped = await post(runId, "required-stop", {
      runId,
      reason: "application_startup_failed",
    });

    expect(await stopped.json()).toEqual({ runId, accepted: true, acceptance: "not_accepted" });

    const refused = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect({ status: refused.status, body: await refused.json() }).toEqual({
      status: 409,
      body: {
        runId,
        exchangeId: `exchange-${runId}`,
        acceptance: "not_accepted",
        error: "runtime_start_not_accepted",
      },
    });
    expect((await evidence(runId)).calls).toEqual([]);
    const resolved = await post(runId, "resolve-application-acceptance", { runId });
    expect(await resolved.json()).toEqual({ runId, acceptance: "not_accepted" });
  });
});

describe("E7 · Realtime · Start refusals through the host", () => {
  it("E7 · Realtime · a design requiring a capability Realtime does not offer is refused at Start, and nothing is created", async () => {
    const runId = "host-e7";
    await setClock(runId, now);

    const refused = await post(
      runId,
      "connection",
      startBody(
        runId,
        {
          conversation: { id: "sentence-test", version: 1 },
          execution: { id: "realtime", version: 1 },
        },
        { steps: ["<step>"], toolDescription: "<tool>", sentence: "<sentence>" },
      ),
    );

    expect({ status: refused.status, body: await refused.json() }).toEqual({
      status: 409,
      body: {
        runId,
        exchangeId: `exchange-${runId}`,
        acceptance: "not_accepted",
        error: "conversation_selection_unavailable",
      },
    });
    expect((await evidence(runId)).calls).toEqual([]);
    expect((await platform.dispatchFetch(controller(runId))).status).toBe(404);
  });

  it("E7 · Realtime · a combination the Runtime's entry does not declare is refused at Start, and nothing is created", async () => {
    const runId = "host-original-only";
    await setClock(runId, now);

    const refused = await post(
      runId,
      "connection",
      startBody(runId, goodbyeSelection, sampleGoodbyeInput()),
    );

    expect({ status: refused.status, body: await refused.json() }).toEqual({
      status: 409,
      body: {
        runId,
        exchangeId: `exchange-${runId}`,
        acceptance: "not_accepted",
        error: "conversation_selection_unavailable",
      },
    });
    expect((await evidence(runId)).calls).toEqual([]);
    expect((await platform.dispatchFetch(controller(runId))).status).toBe(404);
  });

  it("E7 · Cascade is retired: a Start selecting it, or its media profile, is refused, and nothing is created", async () => {
    const cascadeRun = "host-cascade-selection";
    const cascadeProfile = "host-cascade-profile";
    await setClock(cascadeRun, now);
    await setClock(cascadeProfile, now);

    const bySelection = await post(
      cascadeRun,
      "connection",
      startBody(
        cascadeRun,
        { ...originalSelection, execution: { id: "cascade", version: 1 } },
        originalInput(),
      ),
    );

    const byProfile = await post(cascadeProfile, "connection", {
      ...startBody(cascadeProfile, originalSelection, originalInput()),
      profile: "cascade-media-v1",
      connection: { exchangeId: `exchange-${cascadeProfile}`, input: {} },
    });

    expect({ status: bySelection.status, body: await bySelection.json() }).toEqual({
      status: 409,
      body: {
        runId: cascadeRun,
        exchangeId: `exchange-${cascadeRun}`,
        acceptance: "not_accepted",
        error: "conversation_selection_unavailable",
      },
    });
    expect({ status: byProfile.status, body: await byProfile.json() }).toEqual({
      status: 409,
      body: {
        runId: cascadeProfile,
        exchangeId: `exchange-${cascadeProfile}`,
        acceptance: "not_accepted",
        error: "connection_profile_unavailable",
      },
    });

    for (const runId of [cascadeRun, cascadeProfile]) {
      expect((await evidence(runId)).calls).toEqual([]);
      expect((await platform.dispatchFetch(controller(runId))).status).toBe(404);
    }
  });

  it("E7 · Realtime · an input the design's contract refuses is refused at Start with invalid_conversation_input", async () => {
    const runId = "host-input";
    await setClock(runId, now);

    const refused = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, { contract: "original-interview-input/v1" }),
    );

    expect({ status: refused.status, body: await refused.json() }).toMatchObject({
      status: 400,
      body: { acceptance: "not_accepted", error: "invalid_conversation_input" },
    });
  });
});

/**
 * Every failure `/connection` answers is recorded as package 7's `runtime.start_failed`, with its
 * code, status, refusal or defect, acceptance and the first startup stage not reached (#1243).
 * The object's log keeps it even when the Start created no Run.
 */
describe("D12 · Realtime · a failed Start's record through the host", () => {
  const startFailures = async (runId: string) =>
    (await diagnosticRecords(runId))
      .filter(({ type }) => type === "runtime.start_failed")
      .map(({ payloadJson }) => Schema.Unknown.pipe(read)(JSON.parse(payloadJson)));

  it("D12 · Realtime · a Start whose authorization the application never answered is refused as unavailable, not accepted, and its record names why, though no Run was created", async () => {
    const runId = "host-authorization-unanswered";
    await setClock(runId, now);
    const context = labContext(runId);

    const refused = await post(runId, "connection", {
      ...startBody(runId, originalSelection, originalInput()),
      diagnosticsContext: context,
    });

    expect({ status: refused.status, body: await refused.json() }).toEqual({
      status: 503,
      body: {
        runId,
        exchangeId: `exchange-${runId}`,
        acceptance: "not_accepted",
        error: "runtime_delivery_unavailable",
      },
    });
    expect((await evidence(runId)).calls).toEqual([]);
    expect((await platform.dispatchFetch(controller(runId))).status).toBe(404);
    expect(await startFailures(runId)).toEqual([
      {
        source: "runtime_controller",
        runId,
        operation: "connection",
        exchangeId: `exchange-${runId}`,
        error: "runtime_delivery_unavailable",
        status: 503,
        failure: "refusal",
        acceptance: "not_accepted",
        stage: "runtimeAccepted",
        message: 'Worker "eventpulse-lab" not found. Make sure it is running locally.',
      },
    ]);
  });

  it("D12 · Realtime · a Start whose authorization answer breaks its contract gets the defect answer, and its record names the error, though no Run was created", async () => {
    const runId = "host-authorization-broken";
    await setClock(runId, now);

    const failed = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect({ status: failed.status, body: await failed.json() }).toEqual({
      status: 500,
      body: { error: "runtime_controller_failed" },
    });
    expect((await evidence(runId)).calls).toEqual([]);
    expect(await startFailures(runId)).toEqual([
      {
        source: "runtime_controller",
        runId,
        operation: "connection",
        exchangeId: `exchange-${runId}`,
        error: "runtime_controller_failed",
        status: 500,
        failure: "defect",
        acceptance: "not_accepted",
        stage: "runtimeAccepted",
        message: "the admission receipt names no runId",
      },
    ]);
  });

  it("D12 · Realtime · a Start refused before any Run records the refusal it answered", async () => {
    const runId = "host-authorization-refused";
    await setClock(runId, now);

    const refused = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect({ status: refused.status, body: await refused.json() }).toEqual({
      status: 403,
      body: {
        runId,
        exchangeId: `exchange-${runId}`,
        acceptance: "not_accepted",
        error: "runtime_delivery_unauthorized",
      },
    });
    expect(await startFailures(runId)).toEqual([
      {
        source: "runtime_controller",
        runId,
        operation: "connection",
        exchangeId: `exchange-${runId}`,
        error: "runtime_delivery_unauthorized",
        status: 403,
        failure: "refusal",
        acceptance: "not_accepted",
        stage: "runtimeAccepted",
      },
    ]);
  });

  it("D12 · Realtime · an accepted Run whose call OpenAI refuses records the failure as accepted, at the stage it did not reach", async () => {
    const runId = "host-refused-call-record";
    await setClock(runId, now);

    const refused = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect({ status: refused.status, body: await refused.json() }).toEqual({
      status: 502,
      body: {
        runId,
        exchangeId: `exchange-${runId}`,
        acceptance: "accepted",
        error: "provider_call_failed",
      },
    });
    expect(await startFailures(runId)).toEqual([
      {
        source: "runtime_controller",
        runId,
        operation: "connection",
        exchangeId: `exchange-${runId}`,
        error: "provider_call_failed",
        status: 502,
        failure: "refusal",
        acceptance: "accepted",
        stage: "providerCreated",
      },
    ]);
  });
});

const storedLifecycleSchema = Schema.Struct({
  value: loose({
    phase: Schema.String,
    delivery: Schema.Struct({
      status: Schema.String,
      attempts: Schema.Number,
      frozenAt: Schema.Number,
    }).pipe(Schema.NullOr),
  }),
});

/** The Lifecycle as the host stored it. */
async function storedLifecycle(runId: string) {
  const [row] = Schema.Array(Schema.Struct({ row: Schema.String })).pipe(read)(
    await (await probe(runId, "row?table=interview_lifecycle")).json(),
  );

  return storedLifecycleSchema.pipe(read)(JSON.parse(row?.row ?? "null")).value;
}

/** The callbacks the receiver got after the result froze: the delivery attempts. */
async function attemptsAfterFreeze(runId: string) {
  const frozenAt = (await storedLifecycle(runId)).delivery?.frozenAt ?? Infinity;

  return (await evidence(runId)).deliveries.filter(({ at }) => at >= frozenAt);
}

type Delivered = (typeof evidenceSchema)["Type"]["deliveries"][number];

/** A decode in package 7's format, which refuses a field it does not name. */
const strictly = <S extends Schema.Decoder<unknown>>(schema: S) =>
  Schema.decodeUnknownSync(schema, { onExcessProperty: "error" });

/** A delivered body without its usage, which is checked against package 7's format apart. */
function withoutUsage(body: Delivered["body"]) {
  const { runtimeUsage, ...rest } = body;
  expect(() => strictly(runtimeUsageAggregateSchema)(runtimeUsage)).not.toThrow();

  return rest;
}

const isCompletion = (callback: string) => callback === "completeRun";

describe("D27 · Realtime · the frozen result delivered through the host", () => {
  it("D27 · Realtime · once the Run ends its transcript goes out, then package 7's terminal result, with text as OpenAI gave it and no turn for blank text, each turn with its step, ids and flags and the interviewer's with OpenAI's output tokens, and the result with the Runtime's version; the status is stored with the Run", async () => {
    const runId = "host-delivery";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    const liveAt = now;
    openai.reply(openai.latest(), " <opening> ");
    openai.turn("item-1", "  <an answer>\n");
    openai.turn("item-2", "   ");
    await openai.settle();
    await setClock(runId, now + 1_000);
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");

    const delivered = await attemptsAfterFreeze(runId);

    // The opening is the reply the Run asked for, under its own output id; OpenAI's response is
    // `resp-1`, whose account names 10 output tokens. The answer is OpenAI's committed item.
    const snapshot = await createRuntimeTranscriptSnapshot(2, {
      turns: [
        {
          role: "conversationAgent",
          text: " <opening> ",
          step: "interviewing",
          outputId: "reply-1",
          replyId: "resp-1",
          cut: false,
          outputTokens: 10,
        },
        {
          role: "participant",
          text: "  <an answer>\n",
          step: "interviewing",
          commitId: "item-1",
          ignored: false,
        },
      ],
    });

    expect(
      delivered.map(({ callback, body }) => ({
        callback,
        body: isCompletion(callback) ? withoutUsage(body) : body,
      })),
    ).toEqual([
      {
        callback: "recordTranscript",
        body: { version: 2, type: "runtimeTranscriptUpdated", runId, snapshot },
      },
      {
        callback: "completeRun",
        body: {
          runId,
          outcome: "completed",
          reason: "participant_stopped",
          liveAt,
          endedAt: liveAt + 1_000,
          transcriptSnapshot: {
            revision: snapshot.revision,
            digest: snapshot.digest,
            turnCount: snapshot.turnCount,
          },
          // Package 7 marks an item failed when its transcription came back with no words.
          transcriptCompleteness: "incomplete",
          transcriptIncompleteReasons: [
            { kind: "eligible_transcript_item_failed", itemId: "item-2", role: "participant" },
          ],
          // The version the platform names the Worker that accepted the Run.
          runtimeVersion: "runtime-version-test",
        },
      },
    ]);
    expect(() => strictly(completedResultSchema)(delivered[1]?.body)).not.toThrow();
    expect((await storedLifecycle(runId)).delivery).toMatchObject({
      status: "delivered",
      attempts: 1,
    });

    // Each change of the transcript went out live before, as package 7's revisions do.
    const live = (await evidence(runId)).deliveries
      .filter(({ at }) => at < liveAt + 1_000)
      .map(({ body }) =>
        Schema.Struct({ snapshot: Schema.Struct({ revision: Schema.Number }) }).pipe(read)(body),
      );

    expect(live.map(({ snapshot: { revision } }) => revision)).toEqual([1, 2]);
  });

  it("D27 · Realtime · temporary failures are retried 2, 4 and 8 s apart, and retries stop 30 s after the result froze, as expired", async () => {
    const runId = "host-delivery-retry";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    await probe(runId, "receiver?answers=unavailable");
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    const frozenAt = (await storedLifecycle(runId)).delivery?.frozenAt ?? 0;

    for (let round = 0; round < 8; round += 1) {
      const { alarmAt } = await evidence(runId);

      if (alarmAt === null) break;
      await setClock(runId, alarmAt);
      await probe(runId, "alarm");
    }

    const attempts = await attemptsAfterFreeze(runId);
    expect(attempts.map(({ at }) => at - frozenAt)).toEqual([0, 2_000, 6_000, 14_000, 22_000]);
    expect(await storedLifecycle(runId)).toMatchObject({
      phase: "ended",
      delivery: { status: "expired", attempts: 5, frozenAt },
    });
    expect(
      (await diagnostics(runId)).find(({ type }) => type === "runtime.publication_expired")
        ?.payload,
    ).toMatchObject({ cutoffAt: frozenAt + 30_000, attemptCount: 5 });
  });

  it("D27 · Realtime · an alarm whose delivery attempt fails returns; the next attempt goes at D27's time, and a second alarm at once, as the platform's retry, sends nothing", async () => {
    const runId = "host-delivery-alarm";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    await probe(runId, "receiver?answers=unreachable");
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    const frozenAt = (await storedLifecycle(runId)).delivery?.frozenAt ?? 0;
    await expect.poll(async () => (await evidence(runId)).alarmAt).toBe(frozenAt + 2_000);

    await setClock(runId, frozenAt + 2_000);
    const alarm = await probe(runId, "alarm");
    const afterAlarm = await evidence(runId);
    const retried = await probe(runId, "alarm");

    expect({ alarm: alarm.status, retried: retried.status }).toEqual({ alarm: 200, retried: 200 });
    expect(afterAlarm.alarmAt).toBe(frozenAt + 2_000 + 4_000);
    expect((await attemptsAfterFreeze(runId)).map(({ at }) => at - frozenAt)).toEqual([0, 2_000]);
    expect((await storedLifecycle(runId)).delivery).toMatchObject({
      status: "pending",
      attempts: 2,
    });
  });

  it("D27 · Realtime · a permanent refusal stops delivery at once, as blocked", async () => {
    const runId = "host-delivery-refused";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    await probe(runId, "receiver?answers=refuses");
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).delivery?.status).toBe("blocked");

    // No retry is due: an alarm past the whole retry window sends nothing more.
    await advance(runId, 60_000);
    expect((await attemptsAfterFreeze(runId)).length).toBe(1);
    expect(
      (await diagnostics(runId)).find(({ type }) => type === "runtime.publication_blocked")
        ?.payload,
    ).toMatchObject({ error: "callback_http_409" });
  });

  it("D27 · Realtime · a Run that never went live delivers package 7's failed-start result, with no transcript", async () => {
    const runId = "host-delivery-failed-start";
    await setClock(runId, now);

    const started = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect(started.status).toBe(200);
    const openai = await OpenAi.connect(runId);
    // Browser audio never comes: the starting deadline ends the Run before it is live.
    await advance(runId, 15_000);
    await openai.settle();
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");

    const delivered = await attemptsAfterFreeze(runId);
    expect(delivered.map(({ callback, body }) => ({ callback, body: withoutUsage(body) }))).toEqual(
      [
        {
          callback: "completeRun",
          body: {
            runId,
            outcome: "failed_to_start",
            endedAt: now,
            runtimeVersion: "runtime-version-test",
          },
        },
      ],
    );
  });
});

describe("D12 · Realtime · package 7's Stop answers and ending sources through the host", () => {
  it("D12 · Realtime · /complete before the Run is live changes nothing, and the Run goes live once browser audio is ready", async () => {
    const runId = "host-stop-setup";
    await setClock(runId, now);
    await post(runId, "connection", startBody(runId, originalSelection, originalInput()));
    await OpenAi.connect(runId);
    await expect.poll(async () => (await state(runId)).phase).toBe("starting");

    const stopped = await post(runId, "complete", { runId, endReason: "participant_stopped" });
    expect({ status: stopped.status, body: await stopped.json() }).toMatchObject({
      status: 200,
      body: { accepted: false, ending: false, idempotent: false, conflict: false },
    });
    expect((await state(runId)).phase).toBe("starting");
    await post(runId, "media-ready", { runId });
    await expect.poll(async () => (await state(runId)).phase).toBe("live");
  });

  it.each([
    {
      name: "a /complete naming its source",
      end: (runId: string) =>
        post(runId, "complete", {
          runId,
          endReason: "participant_stopped",
          source: "browser_close",
        }),
      source: "browser_close",
    },
    {
      name: "Product's required stop",
      end: (runId: string) =>
        post(runId, "required-stop", { runId, reason: "application_startup_failed" }),
      source: "application_startup_failed",
    },
    {
      // Original closes with no farewell: the opening, in flight, plays out, then the margin.
      name: "the time limit",
      end: async (runId: string, openai: OpenAi) => {
        await advance(runId, 10_000);
        openai.reply(openai.latest(), "<question>");
        await openai.settle();
        await advance(runId, 2_000);
      },
      source: "timebox_alarm",
    },
  ])(
    "D12 · Realtime · runtime.ending names package 7's source for $name",
    async ({ end, source }) => {
      const runId = `host-source-${source}`;
      await setClock(runId, now);
      const { openai, events } = await goLive(runId, originalSelection, originalInput(10_000));
      await end(runId, openai);
      await settleEnding(runId, openai);
      expect(
        runtimeEvents(readEvents(await events)).find(({ name }) => name === "runtime.ending"),
      ).toMatchObject({ source });
    },
  );

  it("D12 · Realtime · runtime.ending names the session's loss as package 7 does", async () => {
    const runId = "host-source-lost";
    await setClock(runId, now);
    const { openai, events } = await goLive(runId, originalSelection, originalInput());
    openai.close();
    await expect.poll(async () => (await state(runId)).phase).toBe("ended");
    expect(
      runtimeEvents(readEvents(await events)).find(({ name }) => name === "runtime.ending"),
    ).toMatchObject({ endReason: "runtime_failed", source: "session_disconnected" });
  });
});

const startupStages = [
  "runtimeAccepted",
  "modelPrepared",
  "providerRequested",
  "providerCreated",
  "sessionConnected",
  "liveAt",
];

describe("D12 · Realtime · diagnostics under package 7's names", () => {
  it("D12 · Realtime · /diagnostics answers package 7's records for a Questions Run: its startup, transitions, tool calls, provider events and closing assessment, each as its declaration reads it", async () => {
    const runId = "host-diagnostics";
    await setClock(runId, now);

    const { openai } = await goLive(
      runId,
      questionsSelection,
      sampleQuestionsInput(["<question 1>", "<question 2>"]),
    );

    const first = openai.latest();
    openai.speak(first, "<question 1 asked>");
    const moved = openai.call(first, "next_question");
    openai.finish(first, "<question 1 asked>");
    await openai.settle();
    const second = openai.latest();
    openai.speak(second, "<question 2 asked>");
    const finished = openai.call(second, "finish_interview");
    openai.finish(second, "<question 2 asked>");
    // The closing sentence follows once the second question has played (D5).
    openai.send({ type: "output_audio_buffer.stopped", response_id: second });
    await openai.settle();
    openai.reply(openai.latest(), sampleClosingSentence);
    await openai.settle();
    await advance(runId, 2_000);
    await settleEnding(runId, openai);

    const records = await diagnosticRecords(runId);

    const payloads = (type: string) =>
      records.flatMap((record) =>
        record.type === type
          ? [{ payload: Schema.Unknown.pipe(read)(JSON.parse(record.payloadJson)) }]
          : [],
      );

    expect(
      payloads("runtime.startup").map(
        ({ payload }) => startupObservationSchema.pipe(read)(payload).stage,
      ),
    ).toEqual(startupStages);
    expect(
      payloads("conversation.transition").map(({ payload }) =>
        questionsDiagnostics["conversation.transition"].pipe(read)(payload),
      ),
    ).toEqual([
      {
        from: { phase: "live", step: "question-1" },
        to: { phase: "live", step: "question-2" },
        questionIndex: 1,
      },
      {
        from: { phase: "live", step: "question-2" },
        to: { phase: "closing", farewell: true },
        questionIndex: 1,
      },
      {
        from: { phase: "closing", farewell: true },
        to: { phase: "ending" },
        questionIndex: 1,
      },
    ]);
    expect(
      payloads("runtime.tool_call_handled").map(({ payload }) =>
        runtimeToolCallPayloadSchema.pipe(read)(payload),
      ),
    ).toEqual([
      expect.objectContaining({
        toolName: "next_question",
        toolCallId: moved,
        responseId: first,
        argumentsBytes: 2,
        state: { phase: "live", step: "question-1" },
        outcome: "transitioned",
        to: { phase: "live", step: "question-2" },
      }),
      expect.objectContaining({
        toolName: "finish_interview",
        toolCallId: finished,
        responseId: second,
        state: { phase: "live", step: "question-2" },
        outcome: "transitioned",
        to: { phase: "closing", farewell: true },
      }),
    ]);

    const observed = payloads("realtime.provider_event_observed").map(
      ({ payload }) =>
        realtimeDiagnostics["realtime.provider_event_observed"].pipe(read)(payload)
          .providerEventType,
    );

    expect(observed).toContain("response.done");
    expect(
      payloads("conversation.closing_assessment").map(({ payload }) =>
        questionsDiagnostics["conversation.closing_assessment"].pipe(read)(payload),
      ),
    ).toEqual([
      {
        warnings: [],
        finalizedAt: (await storedLifecycle(runId)).delivery?.frozenAt,
        endReason: "agent_requested_end",
      },
    ]);
  });

  it("D23 · Realtime · the event stream carries only the live stream's declared events through a Questions Run's tool calls, closing and ending, and none of its records", async () => {
    const runId = "host-declared-stream";
    await setClock(runId, now);

    const { openai, events } = await goLive(
      runId,
      questionsSelection,
      sampleQuestionsInput(["<question 1>", "<question 2>"]),
    );

    const first = openai.latest();
    openai.speak(first, "<question 1 asked>");
    openai.call(first, "next_question");
    openai.finish(first, "<question 1 asked>");
    await openai.settle();
    const second = openai.latest();
    openai.speak(second, "<question 2 asked>");
    openai.call(second, "finish_interview");
    openai.finish(second, "<question 2 asked>");
    openai.send({ type: "output_audio_buffer.stopped", response_id: second });
    await openai.settle();
    openai.reply(openai.latest(), sampleClosingSentence);
    await openai.settle();
    await advance(runId, 2_000);
    await settleEnding(runId, openai);

    const names = readEvents(await events).map(({ name }) => name);
    const declared: readonly string[] = liveEventNames;
    expect(names.filter((name) => !declared.includes(name))).toEqual([]);
    expect(new Set(names)).toEqual(
      new Set([
        "session.connected",
        "session.provider_event",
        "session.control_sent",
        "runtime.conversation_state",
        "runtime.ending",
        "session.closed",
        "runtime.controller_completed",
      ]),
    );
    // The Run recorded its diagnostics all the same; none of their kinds is a stream event.
    const kinds = new Set((await diagnosticRecords(runId)).map(({ type }) => type));
    expect(kinds.size).toBeGreaterThan(0);
    expect(names.filter((name) => kinds.has(name))).toEqual([]);
  });
});

/** Lab's diagnostics context for a Run, as Lab's Start names it (`worker/lab/routes/labRuntime.ts`). */
const labContext = (runId: string) => ({
  surface: "lab",
  environment: "local",
  appResourceKind: "lab_run",
  appResourceId: runId,
});

/** The `runtime.live_degraded` records a Run answers, each payload as recorded. */
const degradationsOf = async (runId: string) =>
  (await diagnosticRecords(runId))
    .filter(({ type }) => type === "runtime.live_degraded")
    .map(({ payloadJson }) =>
      Schema.Record(Schema.String, Schema.Unknown).pipe(read)(JSON.parse(payloadJson)),
    );

/**
 * Package 7's records, measured at 87e5b04c through its durable Realtime host with a controlled
 * side connection (#1156; `~/.cache/eventpulse/runs/2026-11-07-runtime-target-1156/`).
 */
describe("D12 · Realtime · package 7's diagnostics context and failure records through the host", () => {
  /**
   * Package 7 records an OpenAI error while its Run is live as the Run's degradation, once per
   * Run, before the error's own record, and the Run stays live: `{ source: "provider", errorText,
   * code, degradationKind: "provider_error", sessionId }`, after the context. OpenAI's message is
   * kept as package 7 keeps a diagnostic's text: `"Bad  value.\n  here"` reads `"Bad value.
   * here"`.
   */
  it("D12 · Realtime · an OpenAI error while live records package 7's provider_error once, with OpenAI's message and code, before the error's own record, and the Run stays live", async () => {
    const runId = "host-provider-error";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput(), { surface: "lab" });
    openai.send(
      { type: "error", error: { message: "Bad  value.\n  here", code: "invalid_value" } },
      { type: "error", error: { message: "Second.", code: "other_code" } },
    );
    await expect
      .poll(async () =>
        (await diagnosticRecords(runId)).filter(
          ({ type, payloadJson }) =>
            type === "realtime.provider_event_observed" && payloadJson.includes('"error"'),
        ),
      )
      .toHaveLength(2);

    expect(await degradationsOf(runId)).toEqual([
      {
        source: "provider",
        errorText: "Bad value. here",
        code: "invalid_value",
        degradationKind: "provider_error",
        sessionId: "rtc_host_provider_error",
      },
    ]);
    const types = (await diagnosticRecords(runId)).map(({ type }) => type);
    const degraded = types.indexOf("runtime.live_degraded");
    expect(types.slice(degraded, degraded + 2)).toEqual([
      "runtime.live_degraded",
      "realtime.provider_event_observed",
    ]);
    expect((await state(runId)).phase).toBe("live");
  });

  /**
   * Package 7, measured at 87e5b04c (#1160): its Realtime Run is live once the side connection
   * opens, before the browser's audio is ready, so an OpenAI error and an error event on the side
   * connection in that window record `provider_error` and `sideband_websocket`. An error with
   * neither message nor code reads `"OpenAI sideband provider error observed."`, with no code.
   * Each kind is recorded once per Run, so the same failures once live record nothing more.
   */
  it("D12 · D20 · Realtime · an OpenAI error and a side connection error after the execution connected, before browser audio, record package 7's provider_error and sideband_websocket, and neither again once live", async () => {
    const early = "host-provider-error-early";
    await setClock(early, now);

    const started = await post(early, "connection", {
      ...startBody(early, originalSelection, originalInput()),
      diagnosticsContext: { surface: "lab" },
    });

    expect(started.status).toBe(200);
    const openai = await OpenAi.connect(early);
    await expect
      .poll(async () => storedLifecycle(early))
      .toMatchObject({ phase: "starting", readiness: { execution: true, browserAudio: false } });
    openai.send({ type: "error", error: {} });
    await openai.takenIn();
    expect(await degradationsOf(early)).toHaveLength(1);
    await probe(early, "side-error");

    const failures = [
      {
        source: "provider",
        errorText: "OpenAI sideband provider error observed.",
        degradationKind: "provider_error",
        sessionId: "rtc_host_provider_error_early",
      },
      {
        source: "realtime_execution",
        errorText: "OpenAI sideband WebSocket closed unexpectedly.",
        degradationKind: "sideband_websocket",
        sessionId: "rtc_host_provider_error_early",
      },
    ];

    await expect.poll(async () => degradationsOf(early)).toEqual(failures);
    expect((await state(early)).phase).toBe("starting");

    await post(early, "media-ready", { runId: early });
    await expect.poll(async () => (await state(early)).phase).toBe("live");
    await openai.settle();
    openai.send({ type: "error", error: { message: "After live.", code: "late_code" } });
    await probe(early, "side-error");
    await openai.takenIn();
    expect(
      (await diagnosticRecords(early)).filter(
        ({ type, payloadJson }) =>
          type === "realtime.provider_event_observed" && payloadJson.includes("late_code"),
      ),
    ).toHaveLength(1);
    expect(await degradationsOf(early)).toEqual(failures);
    expect((await state(early)).phase).toBe("live");
  });

  /**
   * Package 7 records no degradation for OpenAI's answers to Ending's steps
   * (`input_audio_buffer_commit_empty`, `response_cancel_not_active`). It records an error in a
   * closing, Goodbye's included, and in Ending.
   */
  it("D12 · Realtime · OpenAI's answers to Ending's steps record none; an error in Goodbye's closing or in Ending records provider_error, as package 7's", async () => {
    const closing = "host-provider-error-closing";
    await setClock(closing, now);

    const goodbye = await goLive(closing, goodbyeSelection, sampleGoodbyeInput(), {
      surface: "lab",
    });

    goodbye.openai.send(
      { type: "error", error: { message: "x", code: "input_audio_buffer_commit_empty" } },
      { type: "error", error: { message: "y", code: "response_cancel_not_active" } },
    );
    await expect
      .poll(async () =>
        (await diagnosticRecords(closing)).filter(
          ({ type, payloadJson }) =>
            type === "realtime.provider_event_observed" && payloadJson.includes('"error"'),
        ),
      )
      .toHaveLength(2);
    expect(await degradationsOf(closing)).toEqual([]);
    goodbye.openai.reply(goodbye.openai.latest(), "<question>");
    goodbye.openai.turn("item-1", "<answer>");
    await goodbye.openai.settle();
    const answered = goodbye.openai.latest();
    goodbye.openai.call(answered, "finish_interview");
    goodbye.openai.finish(answered, "");
    await goodbye.openai.settle();
    expect(await storedLifecycle(closing)).toMatchObject({ phase: "closing" });
    goodbye.openai.send({ type: "error", error: { message: "In closing.", code: "closing_code" } });
    await expect
      .poll(async () => degradationsOf(closing))
      .toEqual([
        {
          source: "provider",
          errorText: "In closing.",
          code: "closing_code",
          degradationKind: "provider_error",
          sessionId: "rtc_host_provider_error_closing",
        },
      ]);

    const ending = "host-provider-error-ending";
    await setClock(ending, now);
    const original = await goLive(ending, originalSelection, originalInput(), { surface: "lab" });
    original.openai.speak(original.openai.latest(), "<question being asked>");
    await post(ending, "complete", { runId: ending, endReason: "participant_stopped" });
    expect(await storedLifecycle(ending)).toMatchObject({ phase: "ending" });
    original.openai.send({ type: "error", error: { message: "In ending.", code: "ending_code" } });
    await settleEnding(ending, original.openai);
    expect(await degradationsOf(ending)).toEqual([
      {
        source: "provider",
        errorText: "In ending.",
        code: "ending_code",
        degradationKind: "provider_error",
        sessionId: "rtc_host_provider_error_ending",
      },
    ]);
  });

  /**
   * Package 7, measured at 87e5b04c (#1158): an error event on the side connection that no close
   * follows records `{ source: "realtime_execution", errorText: "OpenAI sideband WebSocket closed
   * unexpectedly.", degradationKind: "sideband_websocket", sessionId }`, after the context, once
   * per Run; the Run stays live and goes on reading the connection. Its close still ends the Run
   * as `runtime_failed` (PR #1093's decision).
   */
  it("D12 · Realtime · an error event on the side connection without its close records package 7's sideband_websocket once; the Run stays live and reads what the connection carries after it, and the close that follows ends it as runtime_failed", async () => {
    const runId = "host-side-error";
    await setClock(runId, now);
    const context = labContext(runId);
    const { openai } = await goLive(runId, originalSelection, originalInput(), context);
    openai.reply(openai.latest(), "<opening>");
    await openai.settle();

    expect(await (await probe(runId, "side-error")).json()).toEqual({ ok: true });
    await probe(runId, "side-error");
    openai.turn("item-1", "<an answer after the error>");
    await openai.settle();
    // The answer heard after the error reached the transcript, which went out while live.
    await expect
      .poll(async () =>
        (await evidence(runId)).deliveries
          .filter(({ callback }) => callback === "recordTranscript")
          .map(
            ({ body }) =>
              // The turns' words: their other fields are the delivery test's.
              Schema.Struct({
                snapshot: Schema.Struct({
                  transcript: Schema.Struct({
                    turns: Schema.Array(
                      Schema.Struct({ role: Schema.String, text: Schema.String }),
                    ),
                  }),
                }),
              }).pipe(read)(body).snapshot.transcript,
          )
          .at(-1),
      )
      .toEqual({
        turns: [
          { role: "conversationAgent", text: "<opening>" },
          { role: "participant", text: "<an answer after the error>" },
        ],
      });
    expect((await state(runId)).phase).toBe("live");
    expect(await degradationsOf(runId)).toEqual([
      {
        source: "realtime_execution",
        errorText: "OpenAI sideband WebSocket closed unexpectedly.",
        degradationKind: "sideband_websocket",
        sessionId: "rtc_host_side_error",
      },
    ]);
    expect((await evidence(runId)).hangups).toEqual([]);

    openai.close();
    await expect.poll(async () => (await state(runId)).phase).toBe("ended");
    expect(await state(runId)).toMatchObject({ completion: { endReason: "runtime_failed" } });
    expect((await evidence(runId)).hangups).toEqual(["rtc_host_side_error"]);
    expect(await degradationsOf(runId)).toHaveLength(1);
  });

  /**
   * Package 7 records the same in Original's finishing and in Ending, while the side connection
   * still admits messages, and the Run goes on in each.
   */
  it("D12 · Realtime · an error event on the side connection in Original's finishing or in Ending records package 7's sideband_websocket, and the closing or Ending goes on", async () => {
    const closing = "host-side-error-closing";
    await setClock(closing, now);
    const finishing = await goLive(closing, originalSelection, originalInput(), { surface: "lab" });
    const reply = finishing.openai.latest();
    finishing.openai.speak(reply, "<thanks>");
    finishing.openai.call(reply, "finish_interview");
    finishing.openai.finish(reply, "<thanks>");
    await finishing.openai.settle();
    expect(await storedLifecycle(closing)).toMatchObject({ phase: "closing" });
    await probe(closing, "side-error");
    await expect
      .poll(async () => degradationsOf(closing))
      .toEqual([
        {
          source: "realtime_execution",
          errorText: "OpenAI sideband WebSocket closed unexpectedly.",
          degradationKind: "sideband_websocket",
          sessionId: "rtc_host_side_error_closing",
        },
      ]);
    finishing.openai.send({ type: "output_audio_buffer.stopped", response_id: reply });
    await finishing.openai.settle();
    await advance(closing, 2_000);
    await settleEnding(closing, finishing.openai);
    expect(await state(closing)).toMatchObject({
      completion: { endReason: "agent_requested_end", warnings: [] },
    });

    const ending = "host-side-error-ending";
    await setClock(ending, now);
    const original = await goLive(ending, originalSelection, originalInput(), { surface: "lab" });
    original.openai.speak(original.openai.latest(), "<question being asked>");
    await post(ending, "complete", { runId: ending, endReason: "participant_stopped" });
    expect(await storedLifecycle(ending)).toMatchObject({ phase: "ending" });
    await probe(ending, "side-error");
    await settleEnding(ending, original.openai);
    expect(await state(ending)).toMatchObject({
      completion: { endReason: "participant_stopped" },
    });
    expect(await degradationsOf(ending)).toEqual([
      {
        source: "realtime_execution",
        errorText: "OpenAI sideband WebSocket closed unexpectedly.",
        degradationKind: "sideband_websocket",
        sessionId: "rtc_host_side_error_ending",
      },
    ]);
  });

  /**
   * Package 7 keeps every payload as its sanitizer leaves it, measured at 87e5b04c (#1158): the
   * context's strings and OpenAI's have their whitespace collapsed and secrets redacted, and are
   * cut at 500 characters; a payload whose JSON still exceeds 4,000 bytes is replaced by its
   * omission.
   */
  it("D12 · Realtime · every record's payload is sanitized as package 7 sanitizes it, the Start's context kept once in the opening record, and one still past 4,000 bytes is omitted", async () => {
    const runId = "host-sanitized";
    await setClock(runId, now);

    const { openai } = await goLive(runId, originalSelection, originalInput(), {
      surface: "lab   surface\twith\nspace",
      environment: "env sk-secretKey123 and ek_abc",
      appResourceKind: "lab_run",
      appResourceId: "x".repeat(700),
    });

    openai.send({
      type: "error",
      event_id: "  ev   one  ",
      error: {
        type: "invalid_request_error",
        code: "bad_param",
        message: "A  message\nwith sk-leaked1 secret",
        param: `p${"a".repeat(600)}`,
        event_id: "  client   ev  ",
      },
    });
    await openai.takenIn();
    expect(await degradationsOf(runId)).toHaveLength(1);

    const kept = {
      surface: "lab surface with space",
      environment: "env sk-redacted and ek_redacted",
      appResourceKind: "lab_run",
      appResourceId: `${"x".repeat(497)}...`,
    };

    const records = await diagnosticRecords(runId);

    const opening = records
      .filter(({ type }) => type === "interview.started")
      .map(({ payloadJson }) =>
        hostDiagnostics["interview.started"].pipe(read)(JSON.parse(payloadJson)),
      );

    expect(opening.map(({ application }) => application)).toEqual([kept]);

    const errorEvent = records
      .filter(({ type }) => type === "realtime.provider_event_observed")
      .map(({ payloadJson }) =>
        Schema.Record(Schema.String, Schema.Unknown).pipe(read)(JSON.parse(payloadJson)),
      )
      .find((payload) => payload.providerEventType === "error");

    expect(errorEvent).toEqual({
      providerEventType: "error",
      eventId: "ev one",
      error: {
        type: "invalid_request_error",
        code: "bad_param",
        message: "A message with sk-redacted secret",
        param: `p${"a".repeat(496)}...`,
        eventId: "client ev",
      },
    });
    expect(await degradationsOf(runId)).toEqual([
      {
        source: "provider",
        errorText: "A message with sk-redacted secret",
        code: "bad_param",
        degradationKind: "provider_error",
        sessionId: "rtc_host_sanitized",
      },
    ]);

    const big = "host-sanitized-size";
    await setClock(big, now);

    const sized = await goLive(big, originalSelection, originalInput(), {
      surface: "s".repeat(700),
      environment: "e".repeat(700),
      appResourceKind: "k".repeat(700),
      appResourceId: "i".repeat(700),
    });

    // A reply OpenAI reports done with eight long items: each string cut to 500 characters, its
    // record is still past the bound.
    const long = (letter: string) => letter.repeat(700);
    sized.openai.send({
      type: "response.done",
      event_id: "ev_big",
      response: {
        id: "resp_big",
        status: "completed",
        output: Array.from({ length: 8 }, () => ({
          id: long("i"),
          type: long("t"),
          role: long("r"),
          status: long("s"),
        })),
      },
    });
    await expect
      .poll(async () =>
        (await diagnosticRecords(big)).filter(
          ({ type }) => type === "realtime.provider_event_observed",
        ),
      )
      .toContainEqual(
        expect.objectContaining({
          payloadJson: JSON.stringify({ diagnosticOmitted: true, reason: "payload_size" }),
        }),
      );
    // A record under the bound keeps its payload, the context cut to 500 characters a field.
    const started = (await diagnosticRecords(big)).find(({ type }) => type === "interview.started");
    expect(
      hostDiagnostics["interview.started"].pipe(read)(JSON.parse(started?.payloadJson ?? "null"))
        .application,
    ).toEqual({
      surface: `${"s".repeat(497)}...`,
      environment: `${"e".repeat(497)}...`,
      appResourceKind: `${"k".repeat(497)}...`,
      appResourceId: `${"i".repeat(497)}...`,
    });
  });

  /**
   * Package 7, measured at 87e5b04c (#1160): every event it streams to the browser has its data's
   * secrets redacted (`sk-…` reads `sk-redacted`, `ek_…` reads `ek_redacted`) wherever they are:
   * a provider event's transcript, ids and error, and the source a Stop named. The provider's
   * event types and reply ids, which the pages read for playback, are kept.
   */
  it("D12 · Realtime · every browser event's data has its secrets redacted as package 7 redacts it, and the pages' playback fields are kept", async () => {
    const runId = "host-browser-redaction";
    await setClock(runId, now);

    const { openai, events } = await goLive(runId, originalSelection, originalInput(), {
      surface: "lab sk-ctx1",
    });

    const reply = openai.latest();
    openai.speak(reply, "Hello sk-abc123");
    openai.send(
      {
        type: "response.output_audio_transcript.done",
        response_id: reply,
        item_id: "item_sk-9",
        transcript: "Hello sk-abc123 and ek_live9 done",
      },
      { type: "response.done", response: { id: reply, status: "completed", usage: usage() } },
      { type: "output_audio_buffer.stopped", response_id: reply },
    );
    openai.turn("item-2", "my key is sk-proj-XYZ_9 ok");
    openai.send({
      type: "error",
      event_id: "ev sk-e1",
      error: { message: "Bad sk-err1 thing", code: "c_ek_1", param: "p" },
    });
    await openai.settle();
    expect(await degradationsOf(runId)).toHaveLength(1);
    await post(runId, "complete", {
      runId,
      endReason: "participant_stopped",
      source: "browser sk-stop1",
    });
    await settleEnding(runId, openai);

    const text = await events;
    const streamed = readEvents(text);

    const before = streamed.slice(
      0,
      streamed.findIndex(({ name }) => name === "runtime.ending"),
    );

    const envelope = {
      event: "session.provider_event",
      runId,
      sessionId: "rtc_host_browser_redaction",
    };

    expect(
      before
        .filter(({ name }) => name === "session.provider_event")
        .map(({ payload }) => payload)
        .filter(({ type }) =>
          [
            "response.output_audio_transcript.done",
            "conversation.item.input_audio_transcription.completed",
            "error",
          ].includes(String(type)),
        ),
    ).toMatchObject([
      {
        ...envelope,
        type: "response.output_audio_transcript.done",
        item_id: "item_sk-redacted",
        response_id: reply,
        transcript: "Hello sk-redacted and ek_redacted done",
      },
      {
        ...envelope,
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item-2",
        transcript: "my key is sk-redacted ok",
      },
      {
        ...envelope,
        type: "error",
        event_id: "ev sk-redacted",
        error: { code: "c_ek_redacted", message: "Bad sk-redacted thing", param: "p" },
      },
    ]);
    expect(streamed.find(({ name }) => name === "runtime.ending")?.payload).toMatchObject({
      endReason: "participant_stopped",
      source: "browser sk-redacted",
    });

    const secrets = [
      "sk-ctx1",
      "sk-abc123",
      "ek_live9",
      "item_sk-9",
      "sk-proj",
      "sk-e1",
      "sk-err1",
      "ek_1",
      "sk-stop1",
    ];

    expect(secrets.filter((secret) => text.includes(secret))).toEqual([]);
  });

  /**
   * Package 7's opening reply that the side connection cannot carry fails the session: the Run
   * ends as `runtime_failed` and records `{ source: "runtime_controller", errorText:
   * "provider_command:provider_command_send_failed", degradationKind: "session_failed",
   * sessionId }`. A later command it cannot carry, such as the session update of a Question's
   * move, fails the Run and records none.
   */
  it("D12 · Realtime · an opening the side connection cannot carry fails the Run and records package 7's session failure; a move's session update it cannot carry records none", async () => {
    const opening = "host-unsendable-opening";
    await setClock(opening, now);

    const started = await post(opening, "connection", {
      ...startBody(opening, originalSelection, originalInput()),
      diagnosticsContext: { surface: "lab" },
    });

    expect(started.status).toBe(200);
    const refused = await OpenAi.connect(opening);
    await expect.poll(async () => (await state(opening)).phase).toBe("starting");
    await post(opening, "media-ready", { runId: opening });
    await settleEnding(opening, refused);
    expect(await state(opening)).toMatchObject({ completion: { endReason: "runtime_failed" } });
    expect(await degradationsOf(opening)).toEqual([
      {
        source: "runtime_controller",
        errorText: "provider_command:provider_command_send_failed",
        degradationKind: "session_failed",
        sessionId: "rtc_host_unsendable_opening",
      },
    ]);

    const move = "host-unsendable-update";
    await setClock(move, now);

    const { openai } = await goLive(
      move,
      questionsSelection,
      sampleQuestionsInput(["<question 1>", "<question 2>"]),
    );

    const reply = openai.latest();
    openai.speak(reply, "<question 1 asked>");
    openai.call(reply, "next_question");
    openai.finish(reply, "<question 1 asked>");
    await settleEnding(move, openai);
    expect(await state(move)).toMatchObject({ completion: { endReason: "runtime_failed" } });
    expect(await degradationsOf(move)).toEqual([]);
  });
});

/**
 * Package 7's `session.failed`, which Product's pages read to report a lost connection, measured
 * at 2332efbb through its durable Realtime host with the same scripted call and side connection
 * (#1170). Its envelope is every browser event's; its data:
 *
 * - an opening reply the side connection cannot carry, once live: the failure's text, before the
 *   Run's `runtime.ending`; the opening's dispatch (`session.control_sent`) is never told;
 * - a side connection that cannot be opened while starting, told twice: the kit's failure, with
 *   how long it tried (from its request) and what the connection carried (nothing), then the
 *   setup failure, with the failure's text alone;
 * - a call OpenAI refuses at Start: the failure's text, with no session, as no call exists.
 *
 * A side connection lost while live, and a Run that never gets the browser's audio before its
 * starting deadline, tell none: package 7 tells the first as `session.closed`, and fails the second
 * with no event.
 */
describe("D12 · Realtime · package 7's session.failed through the host", () => {
  it("D12 · Realtime · an opening the side connection cannot carry tells the browser session.failed with package 7's text before the Run's ending, and no dispatch", async () => {
    const runId = "host-told-unsendable-opening";
    await setClock(runId, now);

    const started = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect(started.status).toBe(200);
    const openai = await OpenAi.connect(runId);
    const events = openEvents(runId);
    await expect.poll(async () => (await state(runId)).phase).toBe("starting");
    await post(runId, "media-ready", { runId });
    await settleEnding(runId, openai);

    const stream = readEvents(await events);
    expect(runtimeEvents(stream).map(({ name }) => name)).toEqual([
      "session.connected",
      "runtime.conversation_state",
      "session.failed",
      "runtime.ending",
      "session.closed",
      "runtime.controller_completed",
    ]);
    expect(stream.find(({ name }) => name === "session.failed")?.payload).toEqual({
      event: "session.failed",
      observedAt: new Date(now).toISOString(),
      runId,
      sessionId: "rtc_host_told_unsendable_opening",
      message: "provider_command:provider_command_send_failed",
    });
  });

  it("D12 · Realtime · a side connection that cannot be opened while starting tells the browser session.failed twice, as package 7's kit and its setup failure did", async () => {
    const runId = "host-refused-side";
    await setClock(runId, now);

    const started = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect(started.status).toBe(200);
    await started.json();

    const failures = readEvents(await openEvents(runId)).filter(
      ({ name }) => name === "session.failed",
    );

    const told = {
      event: "session.failed",
      observedAt: new Date(now + 4).toISOString(),
      runId,
      sessionId: "rtc_host_refused_side",
    };

    const message = "sideband_connect:sideband_connect_failed status=503";
    expect(failures.map(({ payload }) => payload)).toEqual([
      { ...told, elapsedMs: 4, message, eventCount: 0, eventTypeCounts: {} },
      { ...told, message },
    ]);
  });

  it("D12 · Realtime · a call OpenAI refuses at Start tells the browser session.failed with package 7's text and no session", async () => {
    const runId = "host-refused-call";
    await setClock(runId, now);

    const started = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect({ status: started.status, body: await started.json() }).toMatchObject({
      status: 502,
      body: { acceptance: "accepted", error: "provider_call_failed" },
    });

    const failures = readEvents(await openEvents(runId)).filter(
      ({ name }) => name === "session.failed",
    );

    expect(failures.map(({ payload }) => payload)).toEqual([
      {
        event: "session.failed",
        observedAt: new Date(now).toISOString(),
        runId,
        message: "provider_call:provider_call_failed status=500 requestId=req_refused",
      },
    ]);
  });

  it("D12 · Realtime · a side connection lost while live, and a Run whose starting deadline passes before browser audio, tell no session.failed", async () => {
    const lost = "host-told-lost";
    await setClock(lost, now);
    const { openai, events } = await goLive(lost, originalSelection, originalInput());
    openai.reply(openai.latest(), "<opening>");
    await openai.settle();
    openai.close();
    await expect.poll(async () => (await state(lost)).phase).toBe("ended");
    const lostStream = readEvents(await events);

    const expired = "host-told-expired";
    await setClock(expired, now);
    await post(expired, "connection", startBody(expired, originalSelection, originalInput()));
    const unready = await OpenAi.connect(expired);
    const expiredEvents = openEvents(expired);
    await advance(expired, 15_000);
    await unready.settle();
    const expiredStream = readEvents(await expiredEvents);

    expect({
      lost: lostStream.filter(({ name }) => name === "session.failed"),
      expired: expiredStream.filter(({ name }) => name === "session.failed"),
    }).toEqual({ lost: [], expired: [] });
  });
});

const lookupSelection = {
  conversation: { id: "lookup-test", version: 1 },
  execution: { id: "realtime", version: 1 },
};

const themesSelection = {
  conversation: { id: "themes-test", version: 1 },
  execution: { id: "realtime", version: 1 },
};

/** The test designs' input: placeholders only, never model-facing text. */
const backgroundInput = {
  steps: ["<step 1>", "<step 2>"],
  toolDescription: "<tool>",
  noteHeading: "<note>",
  fallbackMs: 5_000,
  timeLimitMs: 120_000,
  closingAllowanceMs: 10_000,
};

/** What the test settles a task with: its result, or the failure of its work. */
type TaskSettling = Readonly<{ result: string | readonly string[] }> | Readonly<{ fail: string }>;

/** Settles the task the Run started n-th, as its work would; false when it no longer runs. */
async function settleTask(runId: string, index: number, body: TaskSettling) {
  const response = await probe(runId, `task?index=${String(index)}`, {
    method: "POST",
    body: JSON.stringify(body),
  });

  return Schema.Struct({ settled: Schema.Boolean }).pipe(read)(await response.json()).settled;
}

/** The opening plays and the participant answers: the Design starts a task for the answer. */
async function firstAnswer(openai: OpenAi) {
  openai.reply(openai.latest(), "<question 1>");
  openai.turn("item-1", "<answer 1>");
  await openai.settle();
}

/** OpenAI's automatic reply to the answer calls `next_question`; returns the reply's id. */
function moveOn(openai: OpenAi) {
  const reply = "auto-1";
  openai.send({ type: "response.created", response: { id: reply, metadata: null } });
  openai.speak(reply, "<follow-up>");
  openai.call(reply, "next_question");

  return reply;
}

const instructionsOf = (commands: readonly (typeof commandSchema)["Type"][]) =>
  commands.flatMap(({ type, session }) =>
    type === "session.update"
      ? [
          loose({ instructions: Schema.String.pipe(Schema.optional) }).pipe(read)(session)
            .instructions ?? null,
        ]
      : [],
  );

const taskPasses = async (runId: string) =>
  (await diagnostics(runId))
    .filter(({ type, payload }) => type === "interview.pass" && payload.event === "task_result")
    .map(({ payload }) => payload);

const taskFailures = async (runId: string) =>
  (await diagnostics(runId))
    .filter(({ type }) => type === "interview.task_failed")
    .map(({ payload }) => payload);

describe("B1 · Realtime · tasks through the host", () => {
  it("B1 · D10 · R1 · Realtime · a background lookup started in one step has its result folded into the view as a note in the next, and the note reaches the session", async () => {
    const runId = "host-b1";
    await setClock(runId, now);
    const { openai } = await goLive(runId, lookupSelection, backgroundInput);
    await firstAnswer(openai);
    expect((await evidence(runId)).tasks).toEqual([
      { kind: "lookup", input: "<answer 1>", state: "running" },
    ]);
    const reply = moveOn(openai);
    openai.finish(reply, "<follow-up>");
    await openai.settle();
    openai.reply(openai.latest(), "<question 2>");
    await openai.settle();
    const before = (await evidence(runId)).commands.length;

    expect(await settleTask(runId, 0, { result: "<found>" })).toBe(true);
    await openai.settle();

    const after = (await evidence(runId)).commands.slice(before);
    expect({ types: after.map(({ type }) => type), instructions: instructionsOf(after) }).toEqual({
      types: ["session.update"],
      instructions: ["<step 2>\n<note> <found>"],
    });
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
  });

  it("B2 · D10 · Realtime · a background theme tracker's result reaches the Design and only updates its state: nothing is written and nothing goes out", async () => {
    const runId = "host-b2";
    await setClock(runId, now);
    const { openai } = await goLive(runId, themesSelection, backgroundInput);
    await firstAnswer(openai);
    expect((await evidence(runId)).tasks).toEqual([
      { kind: "themes", input: "<answer 1>", state: "running" },
    ]);
    const before = await evidence(runId);

    expect(await settleTask(runId, 0, { result: ["<theme>"] })).toBe(true);
    await expect.poll(async () => (await taskPasses(runId)).length).toBe(1);

    expect(await taskPasses(runId)).toEqual([
      expect.objectContaining({ stages: ["S2", "S3", "S4", "S5"], wrote: false, phase: "live" }),
    ]);
    const after = await evidence(runId);
    expect({
      commands: after.commands.slice(before.commands.length),
      writes: after.writes.length,
    }).toEqual({ commands: [], writes: before.writes.length });
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
  });

  it("B3 · X5 · Realtime · a task result arriving during the move procedure leaves it undisturbed; its restore brings the current view, note included", async () => {
    const runId = "host-b3";
    await setClock(runId, now);
    const { openai } = await goLive(runId, lookupSelection, backgroundInput);
    await firstAnswer(openai);
    moveOn(openai);
    // The move holds replies with the next step's view, then asks for the move's reply.
    await expect
      .poll(async () => instructionsOf((await evidence(runId)).commands))
      .toEqual(["<step 2>"]);
    await openai.answerSent();
    await expect
      .poll(async () => (await evidence(runId)).commands.at(-1)?.type)
      .toBe("response.create");
    const during = (await evidence(runId)).commands.length;

    expect(await settleTask(runId, 0, { result: "<found>" })).toBe(true);
    await expect.poll(async () => (await taskPasses(runId)).length).toBe(1);
    expect((await evidence(runId)).commands.slice(during)).toEqual([]);

    await openai.settle();
    const restored = (await evidence(runId)).commands.slice(during);
    expect(instructionsOf(restored)).toEqual(["<step 2>\n<note> <found>"]);
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
  });
});

describe("D4 · Realtime · tasks when the Run leaves live, and on a restart", () => {
  it("D4 · Realtime · a task still running when the Run leaves live is interrupted with the Design, and its late result changes nothing", async () => {
    const runId = "host-task-dropped";
    await setClock(runId, now);
    const { openai } = await goLive(runId, lookupSelection, backgroundInput);
    await firstAnswer(openai);

    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    await expect
      .poll(async () => (await evidence(runId)).tasks.map(({ state }) => state))
      .toEqual(["interrupted"]);
    const before = await evidence(runId);

    expect(await settleTask(runId, 0, { result: "<found>" })).toBe(false);
    const after = await evidence(runId);
    expect({
      passes: await taskPasses(runId),
      commands: after.commands.length,
      writes: after.writes.length,
      endReason: (await state(runId)).completion?.endReason,
    }).toEqual({
      passes: [],
      commands: before.commands.length,
      writes: before.writes.length,
      endReason: "participant_stopped",
    });
  });

  it("D14 · Realtime · a restart drops the running task: the Run ends as runtime_failed and no task starts or reports after it", async () => {
    const runId = "host-task-restart";
    await setClock(runId, now);
    const { openai } = await goLive(runId, lookupSelection, backgroundInput);
    await firstAnswer(openai);
    expect((await evidence(runId)).tasks.map(({ state }) => state)).toEqual(["running"]);

    await restartRuntime();
    await setClock(runId, now + 1_000);
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    expect({ tasks: (await evidence(runId)).tasks, passes: await taskPasses(runId) }).toEqual({
      tasks: [],
      passes: [],
    });
  }, 15_000);
});

describe("D10 · Realtime · tasks that deliver no result", () => {
  it("D10 · Realtime · a task whose work fails, or whose kind the host does not run, delivers nothing to the Design, and a diagnostic names it", async () => {
    const failing = "host-task-fails";
    await setClock(failing, now);
    const run = await goLive(failing, lookupSelection, backgroundInput);
    await firstAnswer(run.openai);
    expect(await settleTask(failing, 0, { fail: "<lookup failed>" })).toBe(true);
    await expect
      .poll(async () => taskFailures(failing))
      .toEqual([{ taskId: "lookup-1", taskKind: "lookup", reason: "failed" }]);
    expect(await taskPasses(failing)).toEqual([]);

    const unknown = "host-task-nokinds";
    await setClock(unknown, now);
    const other = await goLive(unknown, lookupSelection, backgroundInput);
    await firstAnswer(other.openai);
    await expect
      .poll(async () => taskFailures(unknown))
      .toEqual([{ taskId: "lookup-1", taskKind: "lookup", reason: "unknown_kind" }]);
    expect({ tasks: (await evidence(unknown)).tasks, passes: await taskPasses(unknown) }).toEqual({
      tasks: [],
      passes: [],
    });
  });

  it("D10 · Realtime · a task that outlasts its kind's maximum duration is interrupted and delivers nothing, and a diagnostic names it", async () => {
    const runId = "host-task-slow";
    await setClock(runId, now);
    const { openai } = await goLive(runId, lookupSelection, backgroundInput);
    await firstAnswer(openai);

    await expect
      .poll(async () => taskFailures(runId))
      .toEqual([{ taskId: "lookup-1", taskKind: "lookup", reason: "timed_out" }]);
    expect((await evidence(runId)).tasks.map(({ state }) => state)).toEqual(["interrupted"]);
    expect(await settleTask(runId, 0, { result: "<found>" })).toBe(false);
    expect(await taskPasses(runId)).toEqual([]);
  });
});

const logSchema = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      seq: Schema.Number,
      at: Schema.Number,
      kind: Schema.String,
      version: Schema.Number,
      payload: Schema.String,
    }),
  ).pipe(Schema.NullOr),
});

type LogRow = NonNullable<(typeof logSchema)["Type"]["rows"]>[number];

/** The Run's diagnostic log as its object's storage holds it; null once its table is gone. */
async function logRows(runId: string) {
  return logSchema.pipe(read)(await (await probe(runId, "log")).json()).rows;
}

/** The Run's object leaves memory; its next request finds only what it stored. */
async function evict(runId: string) {
  // The reset fails the request that asked for it.
  await probe(runId, "evict").catch(() => undefined);
}

/** The Run's state tables, row for row. */
async function stateTables(runId: string) {
  const tables = ["interview_start", "interview_lifecycle", "interview_record", "interview_call"];

  return Promise.all(
    tables.map(async (table) => ({
      table,
      rows: Schema.Unknown.pipe(read)(await (await probe(runId, `row?table=${table}`)).json()),
    })),
  );
}

const day = 24 * 60 * 60 * 1_000;

/** The log's own account in the Run's final summary, and the summary's place in the log. */
function loggedBySummary(rows: readonly LogRow[]) {
  const summary = rows.find(({ kind }) => kind === "interview.run_summary");

  const logged = Schema.Struct({
    diagnosticLog: Schema.Struct({
      rowsWritten: Schema.Number,
      failedWrites: Schema.Number,
      droppedRecords: Schema.Number,
    }),
  }).pipe(read)(JSON.parse(summary?.payload ?? "null")).diagnosticLog;

  return { seq: summary?.seq ?? null, ...logged };
}

/**
 * A Run that goes live, hears one answer and is stopped, then delivered to its receiver. With
 * `refuseAnswer`, the storage refuses the log's writes while the answer is heard.
 */
async function answeredAndStopped(runId: string, refuseAnswer = false) {
  await setClock(runId, now);
  const { openai } = await goLive(runId, originalSelection, originalInput());
  openai.reply(openai.latest(), "<opening>");
  await openai.settle();

  if (refuseAnswer) await probe(runId, "log-refuse?on=1");
  openai.turn("item-1", "<an answer>");
  await openai.settle();

  if (refuseAnswer) await probe(runId, "log-refuse?on=0");
  await setClock(runId, now + 1_000);
  await post(runId, "complete", { runId, endReason: "participant_stopped" });
  await settleEnding(runId, openai);
  await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");
}

/** Every record the Run recorded, as the log was given it. */
async function recordedRows(runId: string) {
  return (await diagnosticRecords(runId)).map(({ type, payloadJson }) => ({
    kind: type,
    payload: payloadJson,
  }));
}

describe("D15 · Realtime · each Run's diagnostic log through the host", () => {
  it("D15 · Realtime · once the Run ended and its object restarted, the log holds every record the Run recorded, in order, at the catalog's version 2, and the summary counts its rows", async () => {
    const runId = "log-restart";
    await answeredAndStopped(runId);
    const recorded = await recordedRows(runId);

    // Records the last state write did not carry are written within 2 seconds.
    await expect
      .poll(async () => (await logRows(runId))?.length, { timeout: 5_000 })
      .toBe(recorded.length);
    await restartRuntime();
    const rows = (await logRows(runId)) ?? [];

    expect(rows.slice(0, recorded.length).map(({ kind, payload }) => ({ kind, payload }))).toEqual(
      recorded,
    );
    expect(rows.map(({ seq }) => seq)).toEqual(rows.map((_, index) => index + 1));
    expect(new Set(rows.map(({ version }) => version))).toEqual(new Set([2]));
    expect(rows[0]?.kind).toBe("interview.started");
    const logged = loggedBySummary(rows);
    expect(logged).toMatchObject({ failedWrites: 0, droppedRecords: 0 });
    expect(logged.rowsWritten).toBe((logged.seq ?? 0) - 1);
    // It restarts workerd and may wait out the log's real 2-second delay: a loaded runner needs
    // more than the default 5 seconds.
  }, 20_000);

  it("D15 · Realtime · a record that no state write carries reaches the log within 2 seconds, while the Run goes on", async () => {
    const runId = "log-waiting";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    await openai.settle();
    const before = (await logRows(runId))?.length ?? 0;

    // OpenAI's rate limits change nothing the Run stores; the Runtime records them all the same.
    openai.send({ type: "rate_limits.updated", rate_limits: [] });
    // The bound starts once the Runtime recorded it: it covers the log's wait, its write and a read.
    await openai.takenIn();

    await expect
      .poll(async () => (await logRows(runId))?.slice(before).map(({ kind }) => kind), {
        timeout: 3_000,
      })
      .toContain("realtime.provider_event_observed");
    expect((await state(runId)).phase).toBe("live");
    // It waits out the log's real 2-second delay, which no test clock moves.
  }, 15_000);

  it("D15 · Realtime · 30 days after the result froze the alarm drops the log, and the Run's state tables are unchanged", async () => {
    const runId = "log-retention";
    await answeredAndStopped(runId);
    const frozenAt = (await storedLifecycle(runId)).delivery?.frozenAt ?? 0;
    await expect.poll(async () => (await evidence(runId)).alarmAt).toBe(frozenAt + 30 * day);
    const kept = await stateTables(runId);

    await setClock(runId, frozenAt + 30 * day - 1);
    await probe(runId, "alarm");
    expect((await logRows(runId))?.length).toBeGreaterThan(0);

    // The object has long left memory: the alarm wakes a fresh one.
    await evict(runId);
    await setClock(runId, frozenAt + 30 * day);
    await probe(runId, "alarm");

    expect(await logRows(runId)).toBeNull();
    expect(await stateTables(runId)).toEqual(kept);
    expect((await evidence(runId)).alarmAt).toBeNull();
  });

  it("D15 · Realtime · a Start refused before any Run leaves its record, which outlives its object and goes 30 days after the refusal, never to open again", async () => {
    const runId = "log-authorization-refused";
    await setClock(runId, now);
    const refusedAt = now;

    const refused = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect(refused.status).toBe(403);
    await evict(runId);
    expect((await logRows(runId))?.map(({ kind }) => kind)).toEqual(["runtime.start_failed"]);
    expect((await evidence(runId)).alarmAt).toBe(refusedAt + 30 * day);

    await setClock(runId, refusedAt + 30 * day);
    await probe(runId, "alarm");

    expect(await logRows(runId)).toBeNull();
    expect((await evidence(runId)).alarmAt).toBeNull();

    // A later object records into no log: another refused Start writes its record at once, and
    // finds the log gone for good.
    await evict(runId);

    const again = await post(
      runId,
      "connection",
      startBody(runId, originalSelection, originalInput()),
    );

    expect(again.status).toBe(403);
    expect(await logRows(runId)).toBeNull();
    expect((await evidence(runId)).alarmAt).toBeNull();
  });

  it("D15 · Realtime · a log write the storage refuses changes neither the Run's result nor its delivery, and the summary counts it", async () => {
    const twin = "log-twin";
    const refusing = "log-refused-write";
    await answeredAndStopped(twin);
    await answeredAndStopped(refusing, true);

    // The same Run, but for its id and times, delivered the same.
    const delivered = async (runId: string) =>
      (await attemptsAfterFreeze(runId)).map(({ callback, body }) => {
        const {
          runId: _runId,
          liveAt: _liveAt,
          endedAt: _endedAt,
          ...rest
        } = isCompletion(callback) ? withoutUsage(body) : body;

        return { callback, body: rest };
      });

    expect(await delivered(refusing)).toEqual(await delivered(twin));
    expect(await storedLifecycle(refusing)).toMatchObject({ phase: "delivered" });
    await expect
      .poll(async () => (await recordedRows(refusing)).length, { timeout: 5_000 })
      .toBeGreaterThan(0);

    const rows = (await logRows(refusing)) ?? [];
    const logged = loggedBySummary(rows);
    expect(logged.failedWrites).toBeGreaterThan(0);
    expect(logged.rowsWritten).toBe((logged.seq ?? 0) - 1);
    // The refused records are missing from the log; the Run recorded them all.
    expect(rows.length).toBeLessThan((await recordedRows(refusing)).length);
  });

  it("D15 · Realtime · the local Runtime's /diagnostics route answers the Run's log page by page, in sequence, the rows a person reads, after its object left memory; a host without the log's reader answers none", async () => {
    const runId = "log-route";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    // Each of OpenAI's rate-limit events is one record: more than two pages of them.
    const filler = { type: "rate_limits.updated", rate_limits: [] };
    openai.send(...Array.from({ length: 2_100 }, () => filler));
    await openai.settle();
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");
    await evict(runId);

    // Reading wakes the object, whose restart the log keeps after the Run's summary, written
    // before the answer.
    const answered = await routeRows(runId);
    const kinds = answered.map(({ kind }) => kind);
    expect(answered.length).toBeGreaterThan(2_000);
    expect(answered.map(({ seq }) => seq)).toEqual(answered.map((_, index) => index + 1));
    expect(kinds).toContain("interview.run_summary");
    expect(kinds.indexOf("interview.restarted")).toBeGreaterThan(
      kinds.indexOf("interview.run_summary"),
    );
    expect(answered).toEqual(await logRows(runId));

    const unknown = await platform.dispatchFetch(`${controller(runId, "diagnostics")}?cursor=-1`);
    expect({ status: unknown.status, body: await unknown.json() }).toEqual({
      status: 400,
      body: { error: "invalid_diagnostic_cursor" },
    });

    // Production's host keeps the same log and reads none of it.
    const production = "host-production-log";
    await setClock(production, now);
    const live = await goLive(production, originalSelection, originalInput());
    await post(production, "complete", { runId: production, endReason: "participant_stopped" });
    await settleEnding(production, live.openai);
    await expect.poll(async () => (await logRows(production))?.length ?? 0).toBeGreaterThan(0);

    const refused = await platform.dispatchFetch(
      `${controller(production, "diagnostics")}?cursor=0`,
    );

    expect({ status: refused.status, body: await refused.json() }).toEqual({
      status: 404,
      body: { error: "not_found" },
    });
  }, 30_000);

  it("D15 · Realtime · past 10,000 records the log keeps 10,000 rows, the last the Run's summary with the records it dropped", async () => {
    const runId = "log-ceiling";
    await setClock(runId, now);
    const { openai } = await goLive(runId, originalSelection, originalInput());
    // Each of OpenAI's rate-limit events is one record, and nothing else.
    const filler = { type: "rate_limits.updated", rate_limits: [] };

    for (let sent = 0; sent < 11_000; sent += 500)
      openai.send(...Array.from({ length: 500 }, () => filler));
    await openai.settle();
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");

    const rows = (await logRows(runId)) ?? [];
    expect(rows.length).toBe(10_000);
    expect(rows.at(-1)?.kind).toBe("interview.run_summary");
    const logged = loggedBySummary(rows);
    expect(logged).toMatchObject({ seq: 10_000, rowsWritten: 9_999, failedWrites: 0 });
    expect(logged.droppedRecords).toBeGreaterThan(0);
  }, 60_000);
});

/**
 * A Run's log rows, decoded as the catalog declares each kind's payload, with each payload as the
 * row holds it: a payload with a field its kind does not declare decodes to less than it holds.
 */
function decodedRows(rows: readonly LogRow[]) {
  const schemas = new Map<string, Schema.Decoder<unknown>>([
    ...Object.entries(hostDiagnostics),
    ...Object.entries(realtimeDiagnostics),
  ]);

  return rows.map(({ seq, at, kind, version, payload }) => {
    const schema = schemas.get(kind);

    if (schema === undefined) throw new Error(`row ${String(seq)} has the undeclared kind ${kind}`);

    const held: unknown = JSON.parse(payload);

    return { seq, at, kind, version, payload: schema.pipe(read)(held), held };
  });
}

const passSchema = hostDiagnostics["interview.pass"];

const providerEventSchema = realtimeDiagnostics["realtime.provider_event_observed"];

describe("D15 · Realtime · the diagnostic catalog through the host", () => {
  it("D15 · Realtime · a scripted conversation's log opens with what ran, keeps one record per OpenAI message but its fragments, which the message's closing record counts, and links each pass to the message it handled", async () => {
    const runId = "log-catalog";
    await setClock(runId, now);
    const startedAt = now;

    const { openai } = await goLive(
      runId,
      originalSelection,
      originalInput(),
      { surface: "lab", appResourceKind: "lab_run", appResourceId: runId },
      "fr",
    );

    // The opening reply speaks in three fragments; the first arrives a second before the others.
    const opening = openai.latest();
    const firstWordsAt = startedAt + 1_000;
    await setClock(runId, firstWordsAt);

    const [firstWords = ""] = openai.send(
      { type: "response.output_audio_transcript.delta", response_id: opening, delta: "<first>" },
      { type: "output_audio_buffer.started", response_id: opening },
    );

    await openai.takenIn();
    await setClock(runId, startedAt + 2_000);

    const [secondWords = "", thirdWords = "", openingDone = ""] = openai.send(
      { type: "response.output_audio_transcript.delta", response_id: opening, delta: " <more>" },
      { type: "response.output_audio_transcript.delta", response_id: opening, delta: " <end>" },
      {
        type: "response.output_audio_transcript.done",
        response_id: opening,
        transcript: "<first> <more> <end>",
      },
      { type: "response.done", response: { id: opening, status: "completed", usage: usage() } },
      { type: "output_audio_buffer.stopped", response_id: opening },
    );

    // The participant answers; OpenAI transcribes the answer in two fragments, then in full.
    const answerAt = startedAt + 3_000;
    await setClock(runId, answerAt);

    const [speechStarted = ""] = openai.send(
      { type: "input_audio_buffer.speech_started", item_id: "item-1", audio_start_ms: 1_240 },
      { type: "input_audio_buffer.speech_stopped", item_id: "item-1", audio_end_ms: 3_900 },
      { type: "input_audio_buffer.committed", item_id: "item-1" },
      { type: "conversation.item.input_audio_transcription.delta", item_id: "item-1", delta: "<a" },
      { type: "conversation.item.input_audio_transcription.delta", item_id: "item-1", delta: "n>" },
    );

    const [answerDone = ""] = openai.send({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item-1",
      content_index: 0,
      transcript: "<an answer>",
      usage: transcriptionUsage(),
    });

    await openai.takenIn();
    // OpenAI's own reply begins to speak, and the Stop cuts it.
    const cutWordsAt = startedAt + 3_500;
    await setClock(runId, cutWordsAt);

    openai.send(
      { type: "response.created", response: { id: "resp-own", metadata: null } },
      { type: "response.output_audio_transcript.delta", response_id: "resp-own", delta: "<cut>" },
      { type: "output_audio_buffer.started", response_id: "resp-own" },
    );

    await openai.takenIn();
    // A transcription OpenAI began for an item it never closes.
    const orphanAt = startedAt + 4_000;
    await setClock(runId, orphanAt);
    openai.send({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item-orphan",
      delta: "<lost>",
    });
    await openai.settle();
    await post(runId, "complete", { runId, endReason: "participant_stopped" });
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");
    const recorded = (await recordedRows(runId)).length;
    await expect
      .poll(async () => (await logRows(runId))?.length, { timeout: 5_000 })
      .toBe(recorded);
    const rows = decodedRows((await logRows(runId)) ?? []);

    // Every row is of a declared kind at the catalog's version, with its payload and nothing else:
    // no field of package 7's envelope, and the Start's diagnostics context only where the log
    // opens, with what ran.
    expect(new Set(rows.map(({ version }) => version))).toEqual(new Set([2]));
    expect(rows.filter(({ payload, held }) => !isDeepStrictEqual(payload, held))).toEqual([]);
    expect(
      rows
        .slice(1)
        .filter(({ held }) =>
          /"(?:surface|visitId|operationId|runId)"/u.test(JSON.stringify(held)),
        ),
    ).toEqual([]);
    // The instructions the call was created with, as OpenAI received them.
    const [call] = (await evidence(runId)).calls;
    const { text } = Schema.Struct({ text: Schema.String }).pipe(read)(call?.instructions);
    const fingerprint = createHash("sha256").update(text).digest("hex");
    expect(rows[0]).toMatchObject({
      kind: "interview.started",
      payload: {
        combination: originalSelection,
        contract: "original-interview-input/v1",
        requested: {
          reasoningEffort: null,
          interruption: null,
          language: "fr",
          executionSettings: null,
        },
        limits: { timeLimitMs: 300_000, startupExpiresAt: startedAt + 30_000 },
        runtimeVersion: "runtime-version-test",
        instructionsFingerprint: `sha256:${fingerprint}`,
        application: { surface: "lab", appResourceKind: "lab_run", appResourceId: runId },
      },
    });
    expect(JSON.stringify(rows)).not.toContain("<interview instructions>");

    // One record for each OpenAI message but its fragments, in the order they were sent.
    const sent = openai.sent();
    const fragments = sent.filter(({ type }) => type.endsWith(".delta"));

    const observed = rows.flatMap(({ kind, payload }) =>
      kind === "realtime.provider_event_observed" ? [providerEventSchema.pipe(read)(payload)] : [],
    );

    expect(observed.map(({ eventId }) => eventId)).toEqual(
      sent.filter(({ type }) => !type.endsWith(".delta")).map(({ eventId }) => eventId),
    );
    expect(
      observed.filter(({ providerEventType }) => providerEventType.endsWith(".delta")),
    ).toEqual([]);
    expect(observed.find(({ eventId }) => eventId === speechStarted)).toMatchObject({
      audioStartMs: 1_240,
    });

    // The record that closes a message counts its fragments, from the first one's time.
    const closing = (eventId: string) => {
      const found = observed.find((event) => event.eventId === eventId);

      return { firstFragmentAt: found?.firstFragmentAt, fragmentCount: found?.fragmentCount };
    };

    expect(closing(openingDone)).toEqual({ firstFragmentAt: firstWordsAt, fragmentCount: 3 });
    expect(closing(answerDone)).toEqual({ firstFragmentAt: answerAt, fragmentCount: 2 });

    // The cut reply never closes its transcript: the reply's own end, cancelled, counts it.
    const cutEnd = observed.find(
      ({ providerEventType, responseId }) =>
        providerEventType === "response.done" && responseId === "resp-own",
    );

    expect(cutEnd).toMatchObject({
      response: { status: "cancelled" },
      firstFragmentAt: cutWordsAt,
      fragmentCount: 1,
    });
    // The message that never closed is counted at the end of the Run.
    const summary = rows.find(({ kind }) => kind === "interview.run_summary");
    expect(summary?.payload).toMatchObject({
      unclosedFragments: [
        {
          providerEventType: "conversation.item.input_audio_transcription.delta",
          itemId: "item-orphan",
          firstFragmentAt: orphanAt,
          fragmentCount: 1,
        },
      ],
    });

    // Each pass that handled an OpenAI message names it, after the message's own record; a pass
    // that only took in a fragment has none.
    const passes = rows.flatMap(({ seq, kind, payload }) =>
      kind === "interview.pass" ? [{ seq, ...passSchema.pipe(read)(payload) }] : [],
    );

    const seqOf = new Map(
      rows.flatMap(({ seq, kind, payload }) =>
        kind === "realtime.provider_event_observed"
          ? [[providerEventSchema.pipe(read)(payload).eventId, seq] as const]
          : [],
      ),
    );

    const named = passes.flatMap(({ seq, eventId }) =>
      eventId === null ? [] : [{ seq, eventId }],
    );

    for (const { seq, eventId } of named)
      if (!fragments.some((fragment) => fragment.eventId === eventId))
        expect(seqOf.get(eventId) ?? Infinity).toBeLessThan(seq);
    const handled = new Set(named.map(({ eventId }) => eventId));
    expect(handled.has(firstWords)).toBe(true);
    expect([secondWords, thirdWords].filter((eventId) => handled.has(eventId))).toEqual([]);
    expect([openingDone, answerDone, speechStarted].every((eventId) => handled.has(eventId))).toBe(
      true,
    );
    // The transcription is two events, its usage then its text, each with its own pass.
    expect(passes.flatMap(({ eventId, filed }) => (eventId === answerDone ? filed : []))).toEqual([
      { kind: "usage", id: null },
      { kind: "participant_text", id: "item-1" },
    ]);

    // Passes for events that are not OpenAI messages have their own records, and the commands
    // the passes list are the ones OpenAI received.
    expect(passes.find(({ event }) => event === "stop")).toMatchObject({
      eventId: null,
      phaseChanged: true,
    });
    expect(passes.find(({ event }) => event === "browser_audio_ready")).toMatchObject({
      eventId: null,
      phase: "live",
      phaseChanged: true,
    });
    expect(
      passes.flatMap(({ commands }) =>
        commands.flatMap(({ command, id }) => (command.startsWith("call.") ? [] : [id])),
      ),
    ).toEqual((await evidence(runId)).commands.map(({ event_id: eventId }) => eventId));
    // It waits out the log's real 2-second delay, which no test clock moves.
  }, 20_000);
});
