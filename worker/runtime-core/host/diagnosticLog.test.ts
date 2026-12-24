/**
 * The seam between a Run and its diagnostic log (`diagnosticLog.ts`), through a real host in Node
 * over an in-memory storage (`memoryState.testing.ts`): what an entry's own log is handed and when it
 * is told the Run settled, and what becomes of the records production's log emits, which a process
 * of its own (`workersLogs.process.testing.ts`) writes to its real console. OpenAI is the
 * Realtime test driver at its edge, and the application a stand-in at the delivery transport. Time is
 * a `TestClock` the test moves itself. What production emits for a whole Run, and what the local log
 * keeps, are `host.platform.test.ts`'s, on workerd.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { realtimeRecommendedSettings } from "../../providers/openaiRealtime/settings.ts";
import { realtimeTestDriver } from "../../providers/openaiRealtime/testing/testDriver.ts";
import { providerFailure, providerSuccess } from "../../runtime/providerOutcomes.ts";
import { AuthorizationFailure, type RuntimeDelivery } from "../../runtime/runtimeDelivery.ts";
import { createProviderLedInput } from "../../runtime/testing/providerLedSamples.ts";
import { storingDelivery } from "../../runtime/testing/storingDelivery.ts";
import { ApplicationRefused } from "../../shared/contracts/application.ts";
import {
  applicationDeliveryTarget,
  type HostedStartRequest,
} from "../../shared/contracts/runtimeDelivery.ts";
import { loose, read } from "../../shared/testing/schemaReads.ts";
import { HostBackground } from "./background.ts";
import { declareRuntime } from "./declaration.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { hostDiagnostics } from "./hostDiagnostics.ts";
import { hostLayer, openHost, type HostLayers } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { HostDelivery, type HostState } from "./services.ts";
import type { TelemetryLogSink } from "./telemetrySink.ts";
import { capturedWorkersLogs } from "./telemetrySink.testing.ts";

const startedAt = Date.UTC(2040, 0, 1);

const runId = "run-log";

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
  diagnosticsContext: { surface: "  a   surface\nof the application  " },
};

/** An OpenAI whose side connection is refused for good: the Run it started ends at once. */
const endsAtOnce = realtimeTestDriver({
  createCall: async () =>
    providerSuccess({
      status: 201,
      answerSdp: "answer-sdp",
      responseContentType: "application/sdp",
      sessionLocation: "https://provider.test/rtc_log",
      sessionId: "rtc_log",
      upstreamRequestId: "req_call",
    }),
  connectSideband: async () =>
    providerFailure({
      stage: "session_setup",
      code: "sideband_connect_failed",
      providerStatus: 503,
      retryable: false,
    }),
  hangUp: async () => providerSuccess({ status: 204, upstreamRequestId: "req_hangup" }),
});

/** An application that refuses every Start. */
const refusing: RuntimeDelivery = {
  ...storingDelivery(),
  authorize: () =>
    Effect.fail(new AuthorizationFailure({ message: "runtime_delivery_unauthorized" })),
};

/** An application that takes every Start and refuses each result for now. */
const unavailable: RuntimeDelivery = {
  ...storingDelivery(),
  deliver: () => Effect.fail(new ApplicationRefused({ status: 503 })),
};

type Log = NonNullable<HostLayers["diagnosticLog"]>;

/** A host over `state` with this log, on a Worker of a named version. */
const hostOver = (
  state: HostState,
  diagnosticLog: Log,
  delivery: RuntimeDelivery = storingDelivery(),
) =>
  openHost(
    state,
    hostLayer(
      state,
      {
        OPENAI_API_KEY: Redacted.make("test-key"),
        VERSION_METADATA: { id: "worker-version-1" },
      },
      declareRuntime({ "provider-led": [hostedRealtimeOn({ driver: endsAtOnce })] }),
      { delivery: Layer.succeed(HostDelivery, delivery), diagnosticLog },
    ),
  );

type Memory = ReturnType<typeof memoryHostState>;

/** Waits until none of the tasks the object retains still runs. */
const settled = (state: Memory) => Effect.promise(() => state.retained.settledTo(0));

type Handed = Parameters<RunDiagnosticLog["Service"]["record"]>[0];

/**
 * A log of an entry's own: it buffers every record it is handed and ships them as the Run settles,
 * each batch a task of the host's background work.
 */
function shippingLog() {
  const handed: Handed[] = [];
  /** The kinds of each batch shipped, in order: an empty one for a settlement with nothing new. */
  const shipped: string[][] = [];

  const layer = Layer.effect(
    RunDiagnosticLog,
    Effect.gen(function* () {
      const background = yield* HostBackground;
      const services = yield* Effect.context<never>();
      let waiting: string[] = [];

      return RunDiagnosticLog.of({
        record(entry) {
          handed.push(entry);
          waiting.push(entry.kind);
        },
        write: () => undefined,
        flush() {
          const batch = waiting;
          waiting = [];
          Effect.runForkWith(services)(background.detach(Effect.sync(() => shipped.push(batch))));
        },
        tally: () => ({ emittedRecords: handed.length, failedEmissions: 0, droppedRecords: 0 }),
        reset: () => undefined,
      });
    }),
  );

  return { layer, handed, shipped, waiting: () => handed.length - shipped.flat().length };
}

describe("a log an entry hosts in place of production's", () => {
  it.effect(
    "Realtime · is handed each record with its run id, what it ran on and its declaration's visibility and severity, its payload sanitized, and is told as the result freezes and once its delivery is over",
    () =>
      Effect.gen(function* () {
        const log = shippingLog();
        const state = memoryHostState();
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, log.layer);
        yield* host.methods.startRun(startBody);
        yield* settled(state);

        const context = {
          executionId: "realtime",
          conversationId: "provider-led",
          workerVersion: "worker-version-1",
        };

        expect(new Set(log.handed.map(({ runId: of }) => of))).toEqual(new Set([runId]));
        expect(log.handed.filter((record) => record.context.workerVersion === null)).toEqual([]);
        expect(log.handed[0]).toMatchObject({
          runId,
          at: startedAt,
          kind: "run.started",
          version: 4,
          visibility: "operational",
          severity: "info",
          // The payload is an object, its strings' whitespace collapsed.
          payload: { application: { surface: "a surface of the application" } },
          context,
        });
        // Records no production line carries reach it too.
        expect(log.handed.find(({ kind }) => kind === "run.pass")).toMatchObject({
          visibility: "trace",
          severity: "info",
          context,
        });

        // Told twice, and nothing waits after the second: the summary goes with the first, and what
        // the delivery's outcome led to with the second.
        expect(log.shipped.map((kinds) => kinds.includes("run.summary"))).toEqual([true, false]);
        expect(log.shipped[1]).toContain("run.pass");
        expect(log.waiting()).toBe(0);
      }),
  );

  it.effect(
    "is told at once of a Start refused with no Run, whose record names the Start's run id and what it asked for",
    () =>
      Effect.gen(function* () {
        const log = shippingLog();
        const state = memoryHostState();
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, log.layer, refusing);
        yield* Effect.flip(host.methods.startRun(startBody));
        yield* settled(state);

        expect(log.handed).toMatchObject([
          {
            runId,
            kind: "runtime.start_failed",
            visibility: "operational",
            severity: "info",
            context: { executionId: "realtime", conversationId: "provider-led" },
          },
        ]);
        expect(log.shipped).toEqual([["runtime.start_failed"]]);
      }),
  );

  it.effect(
    "Realtime · is told of a failed Run once the delivery of its result is over, and not while it is retried",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        yield* TestClock.setTime(startedAt);
        // The application refuses each result for now, the Run's own first.
        const first = yield* hostOver(state, shippingLog().layer, unavailable);
        yield* first.methods.startRun(startBody);
        yield* settled(state);

        // Its next life finds a Lifecycle that no longer decodes, and a result still to deliver.
        state.storage.sql.exec("UPDATE run_lifecycle SET row = '{'");
        const log = shippingLog();
        const failed = yield* hostOver(state, log.layer, unavailable);
        yield* settled(state);
        const retrying = [...log.shipped];

        for (let attempt = 0; attempt < 4; attempt += 1) {
          yield* TestClock.setTime(state.alarm.at() ?? 0);
          yield* state.alarm.fire(failed.wake);
          yield* settled(state);
        }

        expect(retrying).toEqual([]);
        expect(log.shipped).toEqual([
          ["run.stored_state_undecodable", "runtime.publication_expired"],
        ]);
        expect(log.handed).toMatchObject([
          { runId, severity: "error", context: { executionId: "realtime" } },
          { runId, severity: "error" },
        ]);
      }),
  );

  it.effect.each([
    {
      broken: "Start no longer decodes, which its envelope names by its run id and its execution",
      tables: ["run_start"],
      names: { runId, executionId: "realtime" },
    },
    {
      broken: "envelope and Start no longer decode, which nothing names",
      tables: ["run_envelope", "run_start"],
      names: { runId: null, executionId: null },
    },
  ])(
    "Realtime · is told at once of a failed Run with nothing to deliver whose $broken",
    ({ tables, names }) =>
      Effect.gen(function* () {
        const state = memoryHostState();
        yield* TestClock.setTime(startedAt);
        const first = yield* hostOver(state, shippingLog().layer);
        yield* first.methods.startRun(startBody);
        yield* settled(state);

        for (const table of tables) state.storage.sql.exec(`UPDATE ${table} SET row = '{'`);

        const log = shippingLog();
        yield* hostOver(state, log.layer);
        yield* settled(state);

        expect(log.handed).toMatchObject([
          {
            runId: names.runId,
            kind: "run.stored_state_undecodable",
            // Only the Start names the conversation.
            context: {
              executionId: names.executionId,
              conversationId: null,
              workerVersion: "worker-version-1",
            },
          },
        ]);
        expect(log.shipped).toEqual([["run.stored_state_undecodable"]]);
      }),
  );
});

/** One line of production's console: a JSON object with these fields and no other. */
const readLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      service: Schema.String,
      runId: Schema.NullOr(Schema.String),
      at: Schema.Int,
      kind: Schema.String,
      version: Schema.Int,
      payload: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
  { onExcessProperty: "error" },
);

/** What a process wrote on one stream, line by line. */
const consoleLines = (output: string) =>
  output
    .trimEnd()
    .split("\n")
    .map((line) => readLine(line));

const readSummary = loose({
  payload: loose({ diagnosticLog: hostDiagnostics["run.summary"].fields.diagnosticLog }),
}).pipe(read);

describe("production's log", () => {
  it("is the one a Runtime hosts unless its entry gives another: each record one JSON line on the console, a failure's on the error stream", async () => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      "--no-warnings",
      fileURLToPath(new URL("./workersLogs.process.testing.ts", import.meta.url).href),
    ]);

    expect({ log: consoleLines(stdout), error: consoleLines(stderr) }).toMatchObject({
      log: [
        {
          service: "voiceflare-runtime",
          runId: "run-refused",
          kind: "runtime.start_failed",
          version: 2,
          payload: { error: "missing_credentials:OPENAI_API_KEY", failure: "refusal" },
        },
      ],
      error: [
        {
          service: "voiceflare-runtime",
          runId: null,
          kind: "run.stored_state_undecodable",
          version: 2,
          payload: { kind: "envelope" },
        },
      ],
    });
  });

  it.effect(
    "Realtime · a sink that throws changes neither how the Run ends nor its result, and the summary counts the records it lost, never those production filters",
    () =>
      Effect.gen(function* () {
        /** A Run that ended with this log: its Start's answer, its state and what was delivered. */
        const runWith = (log: Log) =>
          Effect.gen(function* () {
            const state = memoryHostState();
            const delivered: unknown[] = [];
            const delivery = storingDelivery((callback, body) =>
              delivered.push({ callback, body }),
            );
            yield* TestClock.setTime(startedAt);
            const host = yield* hostOver(state, log, delivery);
            const started = yield* host.methods.startRun(startBody);
            yield* settled(state);

            return { started, delivered, state: yield* host.methods.readState(runId) };
          });

        const { layer, lines } = capturedWorkersLogs();
        const twin = yield* runWith(layer);

        // A sink that takes the Run's summary alone.
        const summaries: Parameters<TelemetryLogSink["log"]>[0][] = [];
        let refused = 0;
        const refuse: TelemetryLogSink["log"] = (entry) => {
          if (entry.kind === "run.summary") return void summaries.push(entry);
          refused += 1;
          throw new Error("the sink refused the line");
        };
        const lossy = yield* runWith(RunDiagnosticLog.workersLogs({ log: refuse, error: refuse }));

        expect(lossy).toEqual(twin);
        expect(lossy.state).toMatchObject({ phase: "ended" });

        const before = lines.findIndex(({ entry }) => entry.kind === "run.summary");

        expect(readSummary(lines[before]?.entry).payload.diagnosticLog).toEqual({
          emittedRecords: before,
          failedEmissions: 0,
          droppedRecords: 0,
        });
        expect(summaries.map((entry) => readSummary(entry).payload.diagnosticLog)).toEqual([
          { emittedRecords: 0, failedEmissions: before, droppedRecords: 0 },
        ]);
        expect(before).toBeGreaterThan(0);
        // Everything but the summary was refused, what followed it included.
        expect(refused).toBe(lines.length - 1);
      }),
  );
});
