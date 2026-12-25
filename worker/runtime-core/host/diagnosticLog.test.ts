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
import { ApplicationUnanswered } from "../../runtime/applicationCallbacks.ts";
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

/** An OpenAI that refuses to create the call: the Run is created, and its Start fails with 502. */
const refusesCall = realtimeTestDriver({
  createCall: async () =>
    providerFailure({
      stage: "call_creation",
      code: "provider_call_http_500",
      providerStatus: 500,
      retryable: false,
    }),
});

/**
 * Words that a failure Runtime hears may carry, an application's, a platform's or a storage's,
 * which may echo what a participant said: no line production writes repeats them (#230).
 */
const sentinel = "SENTINEL what the participant said";

type Log = NonNullable<HostLayers["diagnosticLog"]>;

/** The provider keys a host holds: OpenAI's, or none. */
type Keys = Readonly<{ OPENAI_API_KEY?: Redacted.Redacted<string> }>;

/** A host over `state` with this log, on a Worker of a named version. */
const hostOver = (
  state: HostState,
  diagnosticLog: Log,
  delivery: RuntimeDelivery = storingDelivery(),
  driver = endsAtOnce,
  keys: Keys = { OPENAI_API_KEY: Redacted.make("test-key") },
) =>
  openHost(
    state,
    hostLayer(
      state,
      { ...keys, VERSION_METADATA: { id: "worker-version-1" } },
      declareRuntime({ "provider-led": [hostedRealtimeOn({ driver })] }),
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
  it("is the one a Runtime hosts unless its entry gives another: each record one JSON line on the console, a failure's on the error stream, a refusal of the Runtime's own (5xx) among them", async () => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      "--no-warnings",
      fileURLToPath(new URL("./workersLogs.process.testing.ts", import.meta.url).href),
    ]);

    expect({ log: consoleLines(stdout), error: consoleLines(stderr) }).toMatchObject({
      // A client's refusal is an answer like another.
      log: [
        {
          service: "voiceflare-runtime",
          runId: "run-refused-settings",
          kind: "runtime.start_failed",
          version: 3,
          payload: { error: "invalid_execution_settings", status: 400, failure: "refusal" },
        },
      ],
      // A refusal of the Runtime's own, for a key it lacks, is for an operator to look at.
      error: [
        {
          service: "voiceflare-runtime",
          runId: "run-refused-key",
          kind: "runtime.start_failed",
          version: 3,
          payload: {
            error: "missing_credentials:OPENAI_API_KEY",
            status: 503,
            failure: "refusal",
          },
        },
        {
          service: "voiceflare-runtime",
          runId: null,
          kind: "run.stored_state_undecodable",
          version: 3,
          payload: { kind: "envelope", settled: false },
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

/** The lines production's log wrote for a Run, each with its stream and its entry. */
type Lines = ReturnType<typeof capturedWorkersLogs>["lines"];

/** Each line's stream, and its kind's code, status, failure and message as `runtime.start_failed`. */
const startFailures = (lines: Lines) =>
  lines.flatMap(({ stream, entry }) =>
    entry.kind === "runtime.start_failed"
      ? [{ stream, version: entry.version, payload: entry.payload }]
      : [],
  );

describe("the stream production writes a failed Start's line to", () => {
  it.effect.each([
    {
      refused: "a Start with settings its execution does not take",
      start: { executionSettings: {} },
      answers: { status: 400, error: "invalid_execution_settings", failure: "refusal" },
      stream: "log",
    },
    {
      refused: "a Start its application does not authorize",
      start: {},
      delivery: refusing,
      answers: { status: 403, error: "runtime_delivery_unauthorized", failure: "refusal" },
      stream: "log",
    },
    {
      refused: "a Start naming a profile its execution does not accept",
      start: { profile: "unlisted-v1" },
      answers: { status: 409, error: "connection_profile_unavailable", failure: "refusal" },
      stream: "log",
    },
    {
      refused: "a Start whose call OpenAI refuses",
      start: {},
      driver: refusesCall,
      answers: { status: 502, error: "provider_call_failed", failure: "refusal" },
      stream: "error",
    },
    {
      refused: "a Start whose provider key the Runtime lacks",
      start: {},
      keys: {},
      answers: { status: 503, error: "missing_credentials:OPENAI_API_KEY", failure: "refusal" },
      stream: "error",
    },
    {
      refused: "a Start whose application is unavailable for its authorization",
      start: {},
      delivery: {
        ...storingDelivery(),
        authorize: () =>
          Effect.fail(new AuthorizationFailure({ message: "runtime_delivery_unavailable" })),
      },
      answers: { status: 503, error: "runtime_delivery_unavailable", failure: "refusal" },
      stream: "error",
    },
    {
      refused: "a Start its host fails with a defect",
      start: {},
      delivery: {
        ...storingDelivery(),
        authorize: () => Effect.fail(new AuthorizationFailure({ message: "<no code>" })),
      },
      answers: { status: 500, error: "runtime_controller_failed", failure: "defect" },
      stream: "error",
    },
  ] satisfies ReadonlyArray<
    Readonly<{
      refused: string;
      start: Partial<HostedStartRequest>;
      delivery?: RuntimeDelivery;
      driver?: typeof endsAtOnce;
      keys?: Keys;
      answers: Readonly<{ status: number; error: string; failure: string }>;
      stream: "log" | "error";
    }>
  >)(
    "Realtime · $refused is written to the $stream stream: a client's refusal (4xx) is an answer like another, and a refusal of the Runtime's own (5xx) or a defect is for an operator",
    ({ start, delivery, driver, keys, answers, stream }) =>
      Effect.gen(function* () {
        const { layer, lines } = capturedWorkersLogs();
        const state = memoryHostState();
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, layer, delivery, driver, keys);
        const refused = yield* Effect.flip(host.methods.startRun({ ...startBody, ...start }));
        yield* settled(state);

        expect({ refused: { status: refused.status, error: refused.error } }).toEqual({
          refused: { status: answers.status, error: answers.error },
        });
        expect(startFailures(lines)).toMatchObject([{ stream, version: 3, payload: answers }]);
      }),
  );
});

describe("a stored row that no longer decodes, as production writes it", () => {
  it.effect.each([
    {
      when: "whose delivery had settled, a wake with nothing left to tell",
      delivery: storingDelivery(),
      stream: "log",
      settled: true,
    },
    {
      when: "whose delivery was still being tried, which ends it as runtime_failed",
      delivery: unavailable,
      stream: "error",
      settled: false,
    },
  ])("Realtime · a Run $when, goes to the $stream stream", ({ delivery, stream, settled: was }) =>
    Effect.gen(function* () {
      const state = memoryHostState();
      yield* TestClock.setTime(startedAt);
      const first = yield* hostOver(state, capturedWorkersLogs().layer, delivery);
      yield* first.methods.startRun(startBody);
      yield* settled(state);

      state.storage.sql.exec("UPDATE run_lifecycle SET row = '{'");
      const { layer, lines } = capturedWorkersLogs();
      yield* hostOver(state, layer, delivery);
      yield* settled(state);

      expect(
        lines.filter(({ entry }) => entry.kind === "run.stored_state_undecodable"),
      ).toMatchObject([
        {
          stream,
          entry: {
            runId,
            version: 3,
            payload: { kind: "lifecycle", version: "unknown", settled: was },
          },
        },
      ]);
    }),
  );
});

describe("the records of a failed Run that nothing names any more", () => {
  it.effect(
    "Realtime · a Start the Run refuses never takes over its records: each, the refusal's own included, names no Run, and the log is told at once",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        yield* TestClock.setTime(startedAt);
        const first = yield* hostOver(state, shippingLog().layer);
        yield* first.methods.startRun(startBody);
        yield* settled(state);

        for (const table of ["run_envelope", "run_start"])
          state.storage.sql.exec(`UPDATE ${table} SET row = '{'`);

        const log = shippingLog();
        const failed = yield* hostOver(state, log.layer);
        yield* settled(state);
        const refusals = [
          yield* Effect.flip(failed.methods.startRun(startBody)),
          yield* Effect.flip(
            failed.methods.startRun({
              ...startBody,
              runId: "run-other",
              connection: { ...startBody.connection, exchangeId: "exchange-run-other" },
            }),
          ),
        ];
        yield* settled(state);

        expect(refusals.map(({ status, error }) => ({ status, error }))).toEqual([
          { status: 409, error: "runtime_controller_run_failed" },
          { status: 409, error: "runtime_controller_run_failed" },
        ]);
        expect(
          log.handed.map(({ runId: of, kind, context }) => ({
            of,
            kind,
            executionId: context.executionId,
          })),
        ).toEqual([
          { of: null, kind: "run.stored_state_undecodable", executionId: null },
          { of: null, kind: "runtime.start_failed", executionId: null },
          { of: null, kind: "runtime.start_failed", executionId: null },
        ]);
        expect(log.waiting()).toBe(0);
      }),
  );
});

describe("a record that follows the Run's last settlement", () => {
  it.effect(
    "Realtime · a failed Start's record that comes once the Run whose call OpenAI refused has settled, as for its exchange repeated, is told to the log at once",
    () =>
      Effect.gen(function* () {
        const log = shippingLog();
        const state = memoryHostState();
        yield* TestClock.setTime(startedAt);
        const host = yield* hostOver(state, log.layer, storingDelivery(), refusesCall);
        const failed = yield* Effect.flip(host.methods.startRun(startBody));
        yield* settled(state);
        const shipped = log.shipped.length;

        const repeated = yield* Effect.flip(
          host.methods.continueConnection(runId, { exchangeId: startBody.connection.exchangeId }),
        );
        yield* settled(state);

        expect({ failed: failed.status, repeated: repeated.status }).toEqual({
          failed: 502,
          repeated: 409,
        });
        expect(log.handed.at(-1)).toMatchObject({ runId, kind: "runtime.start_failed" });
        expect({ waiting: log.waiting(), shipped: log.shipped.slice(shipped) }).toEqual({
          waiting: 0,
          shipped: [["runtime.start_failed"]],
        });
      }),
  );

  it.effect(
    "Realtime · a wake of a Run whose delivery had settled records its restart, and tells the log at once",
    () =>
      Effect.gen(function* () {
        const state = memoryHostState();
        yield* TestClock.setTime(startedAt);
        const first = yield* hostOver(state, shippingLog().layer);
        yield* first.methods.startRun(startBody);
        yield* settled(state);

        const log = shippingLog();
        yield* hostOver(state, log.layer);
        yield* settled(state);

        expect(log.handed.map(({ kind }) => kind)).toContain("run.restarted");
        expect(log.waiting()).toBe(0);
        expect(log.shipped.flat()).toContain("run.restarted");
      }),
  );
});

describe("the words of a failure Runtime hears, in production", () => {
  it.effect(
    "Realtime · no line production writes repeats an authorization's, a defect's, a receiver's or a corrupted row's words: each failure is named by Runtime's own codes",
    () =>
      Effect.gen(function* () {
        const { layer, lines } = capturedWorkersLogs();

        /** A Run started on a host with production's log, `delivery` its application. */
        const startWith = (delivery: RuntimeDelivery, runOf: string) =>
          Effect.gen(function* () {
            const state = memoryHostState();
            const host = yield* hostOver(state, layer, delivery);
            yield* Effect.exit(
              host.methods.startRun({
                ...startBody,
                runId: runOf,
                connection: { ...startBody.connection, exchangeId: `exchange-${runOf}` },
                deliveryTarget: applicationDeliveryTarget(runOf),
              }),
            );
            yield* settled(state);

            return { state, host };
          });

        yield* TestClock.setTime(startedAt);
        // The application gives no answer, and the platform says why in its own words.
        yield* startWith(
          {
            ...storingDelivery(),
            authorize: () =>
              Effect.fail(
                new AuthorizationFailure({
                  message: "runtime_delivery_unavailable",
                  cause: new Error(sentinel),
                }),
              ),
          },
          "run-unavailable",
        );
        // The authorization fails with a defect whose message is anyone's words.
        yield* startWith(
          {
            ...storingDelivery(),
            authorize: () => Effect.fail(new AuthorizationFailure({ message: sentinel })),
          },
          "run-defect",
        );
        // The receiver refuses the result for good, echoing it in its exception.
        yield* startWith(
          {
            ...storingDelivery(),
            deliver: () =>
              Effect.fail(
                new ApplicationUnanswered({
                  cause: Object.assign(new Error(sentinel), { retryable: false }),
                }),
              ),
          },
          "run-blocked",
        );
        // The receiver fails each attempt for now, echoing the result, until the limit.
        const expiring = yield* startWith(
          {
            ...storingDelivery(),
            deliver: () => Effect.fail(new ApplicationUnanswered({ cause: new Error(sentinel) })),
          },
          "run-expired",
        );

        for (let attempt = 0; attempt < 6; attempt += 1) {
          yield* TestClock.setTime(expiring.state.alarm.at() ?? 0);
          yield* expiring.state.alarm.fire(expiring.host.wake);
          yield* settled(expiring.state);
        }

        // A stored row whose version is a corrupted row's text.
        const corrupted = yield* startWith(storingDelivery(), "run-corrupted");
        corrupted.state.storage.sql.exec(
          "UPDATE run_lifecycle SET row = json_set(row, '$.version', ?)",
          sentinel,
        );
        yield* hostOver(corrupted.state, layer);
        yield* settled(corrupted.state);

        const payloadOf = (of: string, kind: string) =>
          lines.find(({ entry }) => entry.runId === of && entry.kind === kind)?.entry.payload;

        expect({
          unavailable: payloadOf("run-unavailable", "runtime.start_failed"),
          defect: payloadOf("run-defect", "runtime.start_failed"),
          blocked: payloadOf("run-blocked", "runtime.publication_blocked"),
          expired: payloadOf("run-expired", "runtime.publication_expired"),
          corrupted: payloadOf("run-corrupted", "run.stored_state_undecodable"),
        }).toMatchObject({
          unavailable: { status: 503, message: "application_unanswered" },
          defect: { status: 500, failure: "defect" },
          blocked: { error: "callback_permanent_refusal" },
          expired: { lastError: "callback_failed" },
          corrupted: { kind: "lifecycle", version: "invalid" },
        });
        expect(Object.keys(payloadOf("run-defect", "runtime.start_failed") ?? {})).not.toContain(
          "message",
        );
        expect(JSON.stringify(lines).includes("SENTINEL")).toBe(false);
      }),
  );
});
