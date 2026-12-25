// The Runtime Worker of the host's composition on workerd (host.platform.test.ts): Runtime's real
// methods for its application, serving provider-led on Realtime, Gemini Live and Cascade, and
// ordered steps on Cascade, with the host as the Run's controller (`TestHost`). Each Run's object
// keeps the evidence the test reads, by its run id:
//
// - OpenAI is the Realtime test driver and its fake side connection, whose provider end the test
//   process takes over. A Run's name chooses how OpenAI answers it (`refused-call`, `connecting`,
//   `refused-side`, `late-side`, `unsendable-opening`, `unsendable-update`, `late-identity`).
// - Google and Cascade's providers are their stand-ins at their edges, which read no key
//   (worker/providers/geminiLive/testing/standIn.ts, worker/providers/cascade/testing/standIn.ts).
//   A Run named for it (`scripted-gemini`) has a Gemini that says what the test has it say
//   (`/probe/gemini`).
// - The Run's store is production's, observed: each write's bytes, and a write the test makes fail,
//   whose error names a SQLite code beside words of the write's own.
//   So is the object's state, whose deletion the test makes fail or holds until it lets it go, whose
//   alarm the test makes refuse, and which says how many rows the storage counted for the store's
//   statements and which statements each transaction ran. The test says when an object next wakes
//   on the next release, whose tables have each moved one version on (`/probe/next-release`).
// - The Run's log is the local Runtime's, observed: each record the Run recorded, and when the log
//   was told the Run settled. A Run named for it (`production-log`) is hosted as a deployed Runtime
//   hosts it, its log Workers Logs', whose lines the test reads (`/probe/telemetry`), with each record
//   the Run handed it. `/probe/recorded-count` counts a kind's records alone.
// - A Run named for it (`every-kind`) records each kind the host and the executions declare.
// - The application's receivers are a stand-in at the delivery transport: it records each
//   delivery and answers as the test sets, as a receiver that stores what it gets by default, or
//   with a defect of the transport itself. A
//   Run's name may make its authorization fail (`authorization-refused`,
//   `authorization-unanswered`, `authorization-broken`).
// - The host's clock is the test's: it reads the time the test set (`/probe/clock`), and the test
//   fires the alarm when it moves the clock past a deadline (`/probe/alarm`).
//
// The test reaches each object's probes as `/probe/<probe>?run=<run id>`; any other request is
// Runtime's.
import { Clock, Context, Effect, Layer, Schema, SchemaTransformation } from "effect";
import { AuthorizationFailure } from "../../runtime/runtimeDelivery.ts";
import { ApplicationUnanswered } from "../../runtime/applicationCallbacks.ts";
import { ApplicationRefused } from "../../shared/contracts/application.ts";
import { providerFailure, providerSuccess } from "../../runtime/providerOutcomes.ts";
import { PlatformHost } from "../../runtime/testing/platformHost.ts";
import {
  heldKeys,
  testRuntimeEntrypoint,
  type TestRuntimeEnvironment,
} from "../../runtime/testing/runtimeEntrypoint.ts";
import { storedAnswer } from "../../runtime/testing/storingDelivery.ts";
import type { ProviderWebSocket } from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import {
  createFakeRealtimeSideConnection,
  type FakeRealtimeSideConnection,
} from "../../providers/openaiRealtime/testing/fakeSideConnection.ts";
import { realtimeTestDriver } from "../../providers/openaiRealtime/testing/testDriver.ts";
import { cascadeStandIn } from "../../providers/cascade/testing/standIn.ts";
import {
  scriptedGemini,
  scriptedMessage,
  type ScriptedMessage,
} from "../../providers/geminiLive/testing/scriptedSession.ts";
import { geminiLiveStandIn } from "../../providers/geminiLive/testing/standIn.ts";
import { gateTestOptionsDiagnostics } from "../../shared/contracts/gateTestOptions.ts";
import { declareRuntime, type HostedExecution } from "./declaration.ts";
import type { ExecutionDiagnostics } from "./diagnosticCatalog.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import type { ExecutionHosting } from "./execution.ts";
import { gateLayer } from "./gate.ts";
import { hostDiagnostics } from "./hostDiagnostics.ts";
import { hostLayer } from "./hostLayer.ts";
import { hostedCascadeOn } from "./executions/cascade.ts";
import { hostedGeminiLiveOn } from "./executions/geminiLive.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { rollingCodec, type RollingCodec } from "./rollingCodec.ts";
import { HostDelivery, HostGate, type HostEnvironment, type HostState } from "./services.ts";
import { RunStore } from "./store.ts";
import { defaultStoredCodecs, type StoredCodecs, type StoredKind } from "./storedState.ts";
import { capturedWorkersLogs, type TelemetryLine } from "./telemetrySink.testing.ts";

/** The composition's environment: Runtime's, and where the test's clock starts. */
type HostTestEnvironment = TestRuntimeEnvironment &
  HostEnvironment &
  Readonly<{ TEST_CLOCK_START: number }>;

/** Gemini Live and Cascade, each on its stand-in, as every Run's host serves them. */
const onStandIns = () => [
  hostedGeminiLiveOn({ connection: geminiLiveStandIn }),
  hostedCascadeOn({ connection: cascadeStandIn }),
];

/** Gemini Live on the test's Gemini, which `/probe/gemini` has speak. */
const onScript = (runEvidence: Evidence) => {
  const { connection, say } = scriptedGemini();
  runEvidence.gemini = say;

  return hostedGeminiLiveOn({ connection });
};

/** Ordered steps, which runs on Cascade alone, on its stand-in. */
const orderedStepsOnStandIn = () => [hostedCascadeOn({ connection: cascadeStandIn })];

/**
 * Provider-led on Realtime, Gemini Live and Cascade, and ordered steps on Cascade, as the
 * composition's Runtime lists them; each Run's host serves Realtime on the OpenAI its name scripts
 * (`TestHost`).
 */
const served = declareRuntime({
  "provider-led": [hostedRealtimeOn(), ...onStandIns()],
  "ordered-steps": orderedStepsOnStandIn(),
});

/** The test's time, which every host reads once the first object opened. */
let clockAt: number | null = null;

/** The host's clock: the test's time; its timers and its monotonic time are Effect's own. */
function testClock(start: number): Clock.Clock {
  clockAt ??= start;
  const real = Effect.runSync(Effect.clockWith(Effect.succeed));
  const now = () => clockAt ?? start;

  return {
    currentTimeMillisUnsafe: now,
    currentTimeMillis: Effect.sync(now),
    currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: real.monotonicTimeNanos,
    sleep: (duration) => real.sleep(duration),
  };
}

/**
 * What the Runtime took in from a Run's latest side connection: each OpenAI event its listener
 * returned for, the pass the event leads to run within it, since the Runtime reads the connection
 * synchronously. A probe waiting on it is woken at each change, and when the connection closes.
 */
type Reading = {
  takenIn: number;
  readonly open: () => boolean;
  readonly waiting: Set<() => void>;
};

/** One record as the Run handed it to its log. */
type Recorded = Parameters<RunDiagnosticLog["Service"]["record"]>[0];

/** The rows the storage counted for the store's statements by the time a record was emitted. */
type Counted = Readonly<{ storeRows: number }>;

/** A delivery as the receivers' stand-in recorded it. */
type Delivered = Readonly<{ callback: string; body: unknown; at: number }>;

/** What a Run's objects recorded, from every life of its object. */
type Evidence = {
  sides: FakeRealtimeSideConnection[];
  reading: Reading | null;
  /** The reason of each close the Runtime asked of a side connection, in order. */
  closes: string[];
  /** Opens the side connection a `late-side` Run waits for. */
  openSide: (() => void) | null;
  calls: unknown[];
  hangups: string[];
  /**
   * The Run each hang-up was made for, in order, whose safety identifier it carries: null when it
   * names none.
   */
  hangupRuns: (string | null)[];
  writes: number[];
  readiness: unknown[];
  deliveries: Delivered[];
  /** The delivery target each authorization and each delivery was given, in order. */
  targets: unknown[];
  recorded: (Omit<Recorded, "payload"> & Counted & Readonly<{ payload: string }>)[];
  /**
   * How many records the Run had recorded each time its local log was told the Run settled
   * (`flush`), in order.
   */
  flushes: number[];
  /** The lines production's log emitted, in order. */
  lines: (TelemetryLine & Counted)[];
  /** Has Gemini say a server message to a `scripted-gemini` Run. */
  gemini: ((message: ScriptedMessage) => void) | null;
  /** Has OpenAI name the call whose creation a `late-identity` Run stopped waiting for. */
  lateIdentity: (() => Promise<void>) | null;
  /** The cursors of the store's statements, which the storage counts the rows written on. */
  statements: Readonly<{ rowsWritten: number }>[];
  /** The store's statements each transaction ran, one list per transaction, in order. */
  transactions: string[][];
};

/** The rows the storage says the store's statements wrote so far. */
const storeRows = ({ statements }: Evidence) =>
  statements.reduce((sum, { rowsWritten }) => sum + rowsWritten, 0);

const evidence = new Map<string, Evidence>();
/** The Runs whose next state write the storage refuses. */
const failNextWrite = new Set<string>();

/** What a refused write's error says it held, which no record repeats (#230). */
const refusedWriteWords = "<what the participant said in the refused write>";
/** The Runs whose object's storage refuses to be deleted, until the test says otherwise. */
const refuseDeletion = new Set<string>();
/** The Runs whose object's storage refuses any alarm, until the test says otherwise. */
const refuseAlarm = new Set<string>();

/** A deletion the test holds: it settles `reached` once it waits, and goes on once let go. */
type HeldDeletion = Readonly<{
  reached: Promise<void>;
  reach: () => void;
  released: Promise<void>;
  release: () => void;
}>;

/** The Runs whose object's next deletion waits until the test lets it go. */
const heldDeletions = new Map<string, HeldDeletion>();

function heldDeletion(): HeldDeletion {
  let reach = () => {};
  let release = () => {};
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));

  return { reached, reach, released, release };
}
/** The Runs whose object wakes on the next release, which reads this one's rows and writes its own. */
const nextRelease = new Set<string>();
/** How each Run's receiver answers, as the test set it; `stores` by default. */
const receivers = new Map<string, string | null>();

function evidenceOf(name: string): Evidence {
  const existing = evidence.get(name);

  if (existing !== undefined) return existing;
  const created: Evidence = {
    sides: [],
    reading: null,
    closes: [],
    openSide: null,
    calls: [],
    hangups: [],
    hangupRuns: [],
    writes: [],
    readiness: [],
    deliveries: [],
    targets: [],
    recorded: [],
    flushes: [],
    lines: [],
    gemini: null,
    lateIdentity: null,
    statements: [],
    transactions: [],
  };
  evidence.set(name, created);

  return created;
}

/** The server messages a test has Gemini say. */
const decodeMessages = Schema.decodeUnknownSync(Schema.Array(scriptedMessage));

/** A command the Runtime sends OpenAI: its type. */
const commandOf = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
);

/**
 * Runtime's end of a side connection, counting each event it takes in and each close it asks
 * for, and refusing the commands `refuses` names, as a connection that cannot carry them.
 */
function observed(
  runEvidence: Evidence,
  native: ProviderWebSocket,
  refuses: (type: string, replied: boolean) => boolean,
): ProviderWebSocket {
  const reading: Reading = { takenIn: 0, open: () => native.readyState === 1, waiting: new Set() };
  const wake = () => {
    for (const each of reading.waiting) each();
  };
  runEvidence.reading = reading;
  native.addEventListener("close", wake);
  const counted = new Map<
    (event: Readonly<{ data?: unknown; code?: number }>) => void,
    (event: Readonly<{ data?: unknown; code?: number }>) => void
  >();
  let replied = false;

  return {
    get readyState() {
      return native.readyState;
    },
    accept: () => native.accept(),
    close: (code, reason) => {
      runEvidence.closes.push(reason ?? "");
      native.close(code, reason);
      wake();
    },
    addEventListener: (type, listener) => {
      if (type !== "message") return native.addEventListener(type, listener);
      const counting = (event: Readonly<{ data?: unknown; code?: number }>) => {
        try {
          listener(event);
        } finally {
          reading.takenIn += 1;
          wake();
        }
      };
      counted.set(listener, counting);
      native.addEventListener(type, counting);
    },
    removeEventListener: (type, listener) =>
      native.removeEventListener?.(type, counted.get(listener) ?? listener),
    send(data) {
      const { type } = commandOf(data);

      if (refuses(type, replied)) throw new Error("the side connection cannot carry it");

      if (type === "response.create") replied = true;
      native.send(data);
    },
  };
}

/** OpenAI for the Run `name`, answering as its name chooses. */
function driverFor(name: string, runEvidence: Evidence) {
  return realtimeTestDriver({
    createCall: async (input) => {
      runEvidence.calls.push({
        instructions: input.session.instructions,
        tools: input.session.tools.map((tool) => tool.name),
        turnDetection: input.session.inputAudio.turnDetection,
        transcription: input.session.inputAudio.transcription,
        reasoning: input.session.reasoning,
      });

      // A Run named for it has its call refused by OpenAI, as OpenAI's driver reports an HTTP
      // 500: it names no call.
      if (name.includes("refused-call"))
        return providerFailure({
          stage: "call_creation",
          code: "provider_call_http_500",
          providerStatus: 500,
          requestId: "req_refused",
          retryable: false,
        });
      // A Run named for it has its first call's creation stop waiting before OpenAI names the call,
      // which OpenAI names only when the test says so (`/probe/late-identity`).
      if (name.includes("late-identity") && runEvidence.calls.length === 1) {
        const late = {
          status: 201,
          responseContentType: "application/sdp",
          sessionLocation: "https://provider.test/rtc_late",
          sessionId: "rtc_late",
          upstreamRequestId: "req_late",
        };
        runEvidence.lateIdentity = async () => input.onCallIdentified?.(late);

        return providerFailure({
          stage: "call_creation",
          code: "provider_call_request_failed",
          retryable: true,
        });
      }
      const callId = `rtc_${name.replaceAll("-", "_")}`;
      const call = {
        status: 201,
        responseContentType: "application/sdp",
        sessionLocation: `https://provider.test/${callId}`,
        sessionId: callId,
        upstreamRequestId: "req_call",
      };
      await input.onCallIdentified?.(call);

      return providerSuccess({ ...call, answerSdp: "answer-sdp" });
    },
    connectSideband: async () => {
      // A Run named for it never connects: its execution is still connecting.
      if (name.includes("connecting")) return new Promise(() => undefined);

      // A Run named for it has its side connection refused, 4 ms after it was asked for.
      if (name.includes("refused-side")) {
        clockAt = (clockAt ?? 0) + 4;

        return providerFailure({
          stage: "session_setup",
          code: "sideband_connect_failed",
          providerStatus: 503,
          retryable: false,
        });
      }

      // A Run named for it has its side connection open only when the test opens it.
      if (name.includes("late-side"))
        await new Promise<void>((resolve) => {
          runEvidence.openSide = resolve;
        });
      const side = createFakeRealtimeSideConnection();
      runEvidence.sides.push(side);

      // A Run named for it has a command the side connection cannot carry: its opening's reply,
      // or, once a reply was asked for, a session update.
      const refuses = name.includes("unsendable-opening")
        ? (type: string) => type === "response.create"
        : name.includes("unsendable-update")
          ? (type: string, replied: boolean) => replied && type === "session.update"
          : () => false;

      return providerSuccess(observed(runEvidence, side.connection, refuses));
    },
    hangUp: async (input) => {
      runEvidence.hangups.push(input.callId);
      runEvidence.hangupRuns.push(input.runId);

      return providerSuccess({ status: 204, upstreamRequestId: "req_hangup" });
    },
  });
}

/**
 * A table's codec one release on. Its version moves by one, to a shape neither version takes for the
 * other's: the content is held under `next`. The rows this release writes are its previous version's.
 */
function movedOn<Content>(name: StoredKind, { current }: RollingCodec<Content>) {
  const next = Schema.Struct({ next: current.schema }).pipe(
    Schema.decodeTo(
      Schema.toType(current.schema),
      SchemaTransformation.transform({
        decode: ({ next: content }) => content,
        encode: (content) => ({ next: content }),
      }),
    ),
  );

  return rollingCodec<Content, Content>({
    name,
    current: { version: current.version + 1, schema: next },
    previous: { ...current, upcast: (content) => content },
  });
}

/** The next release's codecs: every table that rolls moved on, and the envelope as it is for good. */
const nextReleaseCodecs: StoredCodecs = {
  envelope: defaultStoredCodecs.envelope,
  start: movedOn("start", defaultStoredCodecs.start),
  lifecycle: movedOn("lifecycle", defaultStoredCodecs.lifecycle),
  record_change: movedOn("record_change", defaultStoredCodecs.record_change),
  call: movedOn("call", defaultStoredCodecs.call),
  failure: movedOn("failure", defaultStoredCodecs.failure),
};

/**
 * The Run's store: production's, recording each write's bytes, and failing one when set to. Its rows
 * go through the next release's codecs when the object woke on it.
 */
const storeFor = (name: string, runEvidence: Evidence) =>
  Layer.effect(
    RunStore,
    Effect.map(RunStore.make(nextRelease.has(name) ? nextReleaseCodecs : undefined), (real) =>
      RunStore.of({
        ...real,
        writePass(write) {
          // The storage's words name its SQLite code, and may echo what the write held.
          if (failNextWrite.delete(name))
            throw new Error(`SQLITE_FULL: database or disk is full, holding ${refusedWriteWords}`);
          const bytes = real.writePass(write);
          runEvidence.writes.push(bytes);

          return bytes;
        },
      }),
    ),
  );

/**
 * The application's receivers, as a stand-in at the delivery transport: it records each delivery
 * and answers as the test set it, by default as a receiver that stores what it gets, or fails with
 * a defect, as a transport that broke would, without any answer of the receiver's. A Run named
 * for it has its authorization fail as the delivery composition fails it: refused with a code the
 * host's contract names, unanswered by the application, or answered with a receipt that breaks
 * its contract.
 */
const deliveryFor = (name: string, runEvidence: Evidence) =>
  Layer.succeed(HostDelivery, {
    authorize: (target) =>
      Effect.suspend(() => {
        runEvidence.targets.push(target);

        if (name.includes("authorization-refused"))
          return Effect.fail(
            new AuthorizationFailure({ message: "runtime_delivery_unauthorized" }),
          );

        if (name.includes("authorization-unanswered"))
          return Effect.fail(
            new AuthorizationFailure({
              message: "runtime_delivery_unavailable",
              cause: new Error(
                'Worker "voiceflare-lab" not found. Make sure it is running locally.',
              ),
            }),
          );

        if (name.includes("authorization-broken"))
          return Effect.fail(
            new AuthorizationFailure({ message: "the admission receipt names no runId" }),
          );

        return Effect.void;
      }),
    deliver: (target, callback, delivered) =>
      Effect.gen(function* () {
        runEvidence.targets.push(target);

        if (callback === "reportReadiness") {
          runEvidence.readiness.push(delivered);

          return storedAnswer(callback, delivered);
        }
        runEvidence.deliveries.push({
          callback,
          body: delivered,
          at: yield* Clock.currentTimeMillis,
        });

        switch (receivers.get(name) ?? "stores") {
          case "unreachable":
            return yield* new ApplicationUnanswered({ cause: new Error("receiver unreachable") });
          case "unavailable":
            return yield* new ApplicationRefused({ status: 503 });
          case "refuses":
            return yield* new ApplicationRefused({ status: 409, error: "conflict" });
          case "defect":
            return yield* Effect.die(new Error("the delivery transport broke"));
        }

        return storedAnswer(callback, delivered);
      }),
  });

/**
 * The local Runtime's log, with its reader, which also keeps each record the Run recorded and when
 * it was told the Run settled.
 */
const observedLog = (runEvidence: Evidence) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const built = yield* Layer.build(RunDiagnosticLog.readable);
      const real = Context.get(built, RunDiagnosticLog);

      return Context.add(
        built,
        RunDiagnosticLog,
        RunDiagnosticLog.of({
          ...real,
          record(entry) {
            runEvidence.recorded.push({
              ...entry,
              payload: JSON.stringify(entry.payload),
              storeRows: storeRows(runEvidence),
            });
            real.record(entry);
          },
          flush() {
            runEvidence.flushes.push(runEvidence.recorded.length);
            real.flush();
          },
        }),
      );
    }),
  );

/**
 * Production's log, each of its lines kept as it is emitted, and each record the Run handed it kept
 * too, whatever production made of it, as the local log's are.
 */
const productionLog = (runEvidence: Evidence) =>
  Layer.effect(
    RunDiagnosticLog,
    Effect.gen(function* () {
      const real = yield* RunDiagnosticLog;

      return RunDiagnosticLog.of({
        ...real,
        record(entry) {
          runEvidence.recorded.push({
            ...entry,
            payload: JSON.stringify(entry.payload),
            storeRows: storeRows(runEvidence),
          });
          real.record(entry);
        },
      });
    }),
  ).pipe(
    Layer.provide(
      capturedWorkersLogs((line) =>
        runEvidence.lines.push({ ...line, storeRows: storeRows(runEvidence) }),
      ).layer,
    ),
  );

/** The kinds an execution's part declares, as it hands them over with the Run it makes. */
const ownKinds = (execution: HostedExecution) =>
  Effect.gen(function* () {
    let own: ExecutionDiagnostics = {};
    const runOn = yield* execution.hosting;
    yield* Effect.exit(
      runOn((_hosting, diagnostics) => {
        own = diagnostics;

        return Effect.die("no Run is made here");
      }),
    );

    return own;
  });

/**
 * What an `every-kind` Run records under each declared kind, whatever the kind declares: a kind whose
 * severity its payload tells reads no payload of its own here, and is told as an error.
 */
const everyKindPayload = { failure: "defect", every: "kind" };

/** A refused Start's record, a client's refusal, as its kind declares it, marked as the others are. */
const everyKindRefusal = {
  source: "runtime_controller",
  runId: "every-kind",
  operation: "connection",
  exchangeId: "exchange-every-kind",
  error: "runtime_start_not_accepted",
  status: 409,
  failure: "refusal",
  acceptance: "not_accepted",
  stage: "runtimeAccepted",
  every: "kind",
};

/**
 * `execution` with the kinds of `others` beside its own, whose Run, once its Start is answered,
 * records every kind it may, the host's, its own and theirs, and a refused Start too, whose severity
 * is another's than a defect's.
 */
const recordingEveryKind = (
  execution: HostedExecution,
  others: readonly HostedExecution[],
): HostedExecution => ({
  ...execution,
  hosting: Effect.gen(function* () {
    const theirs = (yield* Effect.forEach(others, ownKinds)).flatMap((own) => Object.entries(own));
    const runOn = yield* execution.hosting;

    return (on) =>
      runOn(
        <Raw, Command, Own extends ExecutionDiagnostics>(
          hosting: ExecutionHosting<Raw, Command, Own>,
          diagnostics: Own,
        ) => {
          const declared: ExecutionDiagnostics = { ...Object.fromEntries(theirs), ...diagnostics };

          const records: readonly (readonly [kind: string, payload: object])[] = [
            ...[hostDiagnostics, gateTestOptionsDiagnostics, declared].flatMap((kinds) =>
              Object.keys(kinds).map((kind) => [kind, everyKindPayload] as const),
            ),
            ["runtime.start_failed", everyKindRefusal],
          ];

          return on<Raw, Command, ExecutionDiagnostics>((context) => {
            const part = hosting(context);

            return {
              ...part,
              connect: (...input) =>
                Effect.tap(part.connect(...input), () =>
                  Effect.map(Clock.currentTimeMillis, (at) => {
                    for (const [kind, payload] of records) context.record(kind, at, payload);
                  }),
                ),
            };
          }, declared);
        },
      );
  }),
});

export class TestHost extends PlatformHost<HostTestEnvironment> {
  /**
   * The object's own state, whose storage refuses its deletion or any alarm while the test says
   * so, holds its deletion until the test lets it go, and keeps the statements each transaction
   * ran.
   */
  protected override state(): HostState {
    const { ctx } = this;
    const { storage } = ctx;
    const name = ctx.id.name ?? "";

    const { statements, transactions } = evidenceOf(name);
    /** The statements of the transaction running, if one is. */
    let running: string[] | null = null;

    return {
      storage: {
        sql: {
          exec: (query, ...bindings) => {
            const cursor = storage.sql.exec(query, ...bindings);

            // The local log's own statements are no save of the Run's.
            if (!query.includes("diagnostic_log")) {
              statements.push(cursor);
              running?.push(query);
            }

            return cursor;
          },
        },
        transactionSync: (body) => {
          const ran: string[] = [];
          running = ran;

          try {
            return storage.transactionSync(body);
          } finally {
            running = null;
            transactions.push(ran);
          }
        },
        setAlarm: async (at) => {
          if (refuseAlarm.has(name)) throw new Error("storage refused the alarm");
          await storage.setAlarm(at);
        },
        deleteAlarm: () => storage.deleteAlarm(),
        deleteAll: async () => {
          const held = heldDeletions.get(name);

          if (held !== undefined) {
            held.reach();
            await held.released;
          }

          if (refuseDeletion.has(name)) throw new Error("storage refused the deletion");
          await storage.deleteAll();
        },
      },
      waitUntil: (task) => ctx.waitUntil(task),
      abort: (reason) => ctx.abort(reason),
    };
  }

  protected layer(state: HostState, bound: HostTestEnvironment) {
    // The keys held as Runtime's Worker holds them, `Redacted`.
    const env = { ...bound, ...heldKeys(bound) };
    const name = this.ctx.id.name ?? "";
    const runEvidence = evidenceOf(name);
    const driver = driverFor(name, runEvidence);
    const store = storeFor(name, runEvidence);
    const delivery = deliveryFor(name, runEvidence);
    // A Run named for it runs under the voice Gate's test options, as a local build selects them.
    const gate = name.includes("gate") ? gateLayer({ noTools: true }) : HostGate.none;

    // Realtime on the test's OpenAI, which the Run's name scripts, and the other executions on
    // their stand-ins, or Gemini Live on the test's Gemini for a Run named for it.
    const realtime = hostedRealtimeOn({ driver });
    const others = name.includes("scripted-gemini") ? [onScript(runEvidence)] : onStandIns();

    const declaration = declareRuntime({
      "provider-led": [
        name.includes("every-kind") ? recordingEveryKind(realtime, others) : realtime,
        ...others,
      ],
      "ordered-steps": orderedStepsOnStandIn(),
    });

    return hostLayer(state, env, declaration, {
      store,
      delivery,
      gate,
      diagnosticLog: name.includes("production-log")
        ? productionLog(runEvidence)
        : observedLog(runEvidence),
    });
  }

  /** The host is opened on the test's clock, which it keeps. */
  protected override clock(env: HostTestEnvironment) {
    return Layer.succeed(Clock.Clock, testClock(env.TEST_CLOCK_START));
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const name = this.ctx.id.name ?? "";
    const runEvidence = evidenceOf(name);
    const side = runEvidence.sides.at(-1);

    switch (url.pathname) {
      case "/probe/provider":
        return side === undefined
          ? new Response("not connected", { status: 409 })
          : new Response(null, { status: 101, webSocket: side.provider });
      case "/probe/open-side": {
        // Opens the side connection a Run named for it is still waiting for.
        const opening = runEvidence.openSide;
        runEvidence.openSide = null;
        opening?.();

        return Response.json({ opened: opening !== null });
      }
      case "/probe/side":
        return Response.json(await this.#side(runEvidence, url.searchParams));
      case "/probe/writes":
        // The bytes of each write the store made for the Run, in order.
        return Response.json(runEvidence.writes);
      case "/probe/recorded-count": {
        // How many records of a kind the Run recorded, read alone.
        const kind = url.searchParams.get("kind");

        return Response.json(runEvidence.recorded.filter((record) => record.kind === kind).length);
      }
      case "/probe/evidence":
        return Response.json({
          commands: runEvidence.sides.flatMap((each) => each.commands),
          sides: runEvidence.sides.length,
          closes: runEvidence.closes,
          sideAwaited: runEvidence.openSide !== null,
          calls: runEvidence.calls,
          hangups: runEvidence.hangups,
          hangupRuns: runEvidence.hangupRuns,
          writes: runEvidence.writes,
          readiness: runEvidence.readiness,
          deliveries: runEvidence.deliveries,
          targets: runEvidence.targets,
          recorded: runEvidence.recorded,
          flushes: runEvidence.flushes,
          transactions: runEvidence.transactions,
          alarmAt: await this.ctx.storage.getAlarm(),
        });
      case "/probe/telemetry":
        // The lines production's log emitted for the Run, in order.
        return Response.json(runEvidence.lines);
      case "/probe/gemini": {
        // Gemini says each message of the body, in order.
        const messages = decodeMessages(await request.json());

        for (const message of messages) runEvidence.gemini?.(message);

        return Response.json({ said: messages.length });
      }
      case "/probe/late-identity": {
        // OpenAI names the call a `late-identity` Run's first creation stopped waiting for.
        const named = runEvidence.lateIdentity;
        runEvidence.lateIdentity = null;
        await named?.();

        return Response.json({ named: named !== null });
      }
      case "/probe/receiver":
        receivers.set(name, url.searchParams.get("answers"));

        return Response.json({ ok: true });
      case "/probe/clock":
        clockAt = Number(url.searchParams.get("at"));

        return Response.json({ ok: true });
      case "/probe/alarm":
        // As the platform fires it: the alarm is no longer set once its handler starts.
        await this.ctx.storage.deleteAlarm();
        await this.alarm();

        return Response.json({ ok: true });
      case "/probe/acceptance":
        // The Run's Start acceptance, as its controller's typed RPC method answers it.
        return Response.json(await this.resolveStartAcceptance(name));
      case "/probe/fail-next-write":
        failNextWrite.add(name);

        return Response.json({ ok: true });
      case "/probe/next-release":
        // The release the Run's object next wakes on: the next one, or this one again.
        if (url.searchParams.get("on") === "1") nextRelease.add(name);
        else nextRelease.delete(name);

        return Response.json({ ok: true });
      case "/probe/refuse-deletion":
        if (url.searchParams.get("on") === "1") refuseDeletion.add(name);
        else refuseDeletion.delete(name);

        return Response.json({ ok: true });
      case "/probe/refuse-alarm":
        if (url.searchParams.get("on") === "1") refuseAlarm.add(name);
        else refuseAlarm.delete(name);

        return Response.json({ ok: true });
      case "/probe/hold-deletion": {
        // Holds the object's next deletion, or lets the one held go.
        if (url.searchParams.get("on") === "1") heldDeletions.set(name, heldDeletion());
        else {
          heldDeletions.get(name)?.release();
          heldDeletions.delete(name);
        }

        return Response.json({ ok: true });
      }
      case "/probe/deletion-reached":
        // Answers once the deletion held waits for the test.
        await heldDeletions.get(name)?.reached;

        return Response.json({ ok: true });
      case "/probe/row": {
        // The rows of a table the store creates with its first row: none while it holds none.
        const table = url.searchParams.get("table") ?? "";

        if (!this.#tables().includes(table)) return Response.json([]);

        if (request.method === "POST") {
          this.ctx.storage.sql.exec(`UPDATE ${table} SET row = ?`, await request.text());

          return Response.json({ ok: true });
        }

        return Response.json(this.ctx.storage.sql.exec(`SELECT row FROM ${table}`).toArray());
      }
      case "/probe/settled":
        // When the Run's terminal delivery settled, as its object marked it: none while it has not.
        return Response.json(
          this.#tables().includes("run_settled")
            ? this.ctx.storage.sql
                .exec("SELECT settled_at FROM run_settled")
                .toArray()
                .map(({ settled_at }) => settled_at)
            : [],
        );
      case "/probe/tables":
        // Every table the object holds, SQLite's own included.
        return Response.json(this.#tables());
      case "/probe/log": {
        // The diagnostic log, read as a person reads it through Cloudflare's query.
        return Response.json({
          rows: this.#tables().includes("diagnostic_log")
            ? this.ctx.storage.sql
                .exec("SELECT seq, at, kind, version, payload FROM diagnostic_log ORDER BY seq")
                .toArray()
            : null,
        });
      }
      case "/probe/evict":
        // The object leaves memory, as the platform evicts it: the next request builds a fresh
        // instance from storage. workerd stays up.
        this.ctx.abort("evicted");

        return Response.json({ ok: true });
      case "/probe/log-refuse":
        // The storage refuses the log's writes while the trigger stands.
        this.ctx.storage.sql.exec(
          url.searchParams.get("on") === "1"
            ? "CREATE TRIGGER refuse_log BEFORE INSERT ON diagnostic_log BEGIN SELECT RAISE(ABORT, 'storage refused the row'); END"
            : "DROP TRIGGER IF EXISTS refuse_log",
        );

        return Response.json({ ok: true });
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

  /** The names of the tables the object holds, but workerd's own, in order. */
  #tables(): readonly string[] {
    return this.ctx.storage.sql
      .exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
      .toArray()
      .flatMap(({ name }) => (typeof name === "string" ? [name] : []));
  }

  /**
   * What the Runtime took in from its latest side connection, whether it still reads it, and the
   * commands it sent: settle's view, without the rest of the evidence. It answers once the
   * Runtime has taken in the `sent` events the test sent, has taken in more than the `seen` the
   * test last read, or has stopped reading: the test waits on the Runtime's progress, never on a
   * pause, and bounds a Runtime that makes none itself.
   */
  async #side(runEvidence: Evidence, query: URLSearchParams) {
    const reading = runEvidence.reading;
    const sent = Number(query.get("sent") ?? "0");
    const seen = Number(query.get("seen") ?? "-1");
    const open = () => {
      try {
        return reading?.open() ?? false;
      } catch {
        // A connection of an object that left memory is read by no one.
        return false;
      }
    };
    const answered = () =>
      reading === null || reading.takenIn >= sent || reading.takenIn > seen || !open();

    if (reading !== null && !answered())
      await new Promise<void>((resolve) => {
        const check = () => {
          if (!answered()) return;
          reading.waiting.delete(check);
          resolve();
        };
        reading.waiting.add(check);
      });

    return {
      commands: runEvidence.sides.flatMap((each) => each.commands),
      takenIn: reading?.takenIn ?? 0,
      open: open(),
    };
  }
}

/** The composition's probes, which reach the object of the Run they name. */
function front(request: Request, env: HostTestEnvironment) {
  const url = new URL(request.url);

  return url.pathname.startsWith("/probe/")
    ? env.RUN_CONTROLLER.getByName(url.searchParams.get("run") ?? "").fetch(request)
    : null;
}

export default testRuntimeEntrypoint(served, front);
