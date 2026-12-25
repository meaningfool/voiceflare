/**
 * The host on workerd (Alchemy's local runtime), reached through Runtime's real methods for its application,
 * which the test calls over RPC as Lab's typed stub calls them, through the composition's caller
 * (./runtimeCaller.worker.testing.ts). Runtime's Worker (./host.worker.testing.ts) binds the host
 * as the Run's controller, with OpenAI replaced by the Realtime test driver and its fake side
 * connection, and Google and Cascade's providers by their stand-ins, on which a restart is checked
 * on every execution. The test process plays OpenAI's side of the side connection: it answers each
 * command Carry out sends as OpenAI does, and speaks the replies a scenario needs. Time is the
 * test's: the host's clock reads a value the test sets, and the test fires the alarm when it moves
 * the clock past a deadline. The application's receivers are a stand-in at the delivery
 * transport: it records each delivery and answers as the test sets, as a receiver that stores what
 * it gets by default.
 */
import { makeRpcStub } from "@alchemy.run/cloudflare/Bridge";
import { Effect, Schema, Stream } from "effect";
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
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { platformBuildOptions } from "../../shared/testing/platformBuild.ts";
import type { DiagnosticRow } from "./diagnosticPage.ts";
import { diagnosticPageSchema } from "./diagnosticPage.testing.ts";
import type { RuntimeDiagnosticsContext } from "../../shared/contracts/runtimeStart.ts";
import { startupObservationSchema } from "../../shared/contracts/startupDiagnostics.ts";
import { RuntimeRefused, type ApplicationRuntimeMethods } from "../../shared/contracts/runtime.ts";
import { attachmentProtocols } from "../../shared/contracts/runtimeConnection.ts";
import { runtimeTerminalResultSchema } from "../../shared/contracts/runtimeTerminalResult.ts";
import { createRuntimeTranscriptSnapshot } from "../../shared/runtimeTranscriptSnapshot.ts";
import { hostDiagnostics } from "./hostDiagnostics.ts";
import type { LiveEventName } from "./outward.ts";
import { providerLedDiagnostics } from "../../shared/contracts/conversationRecords.ts";
import { executionDiagnostics as realtimeDiagnostics } from "../../providers/openaiRealtime/diagnostics.ts";
import {
  realtimeRecommendedSettings,
  type RealtimeExecutionSettings,
} from "../../providers/openaiRealtime/settings.ts";
import { cascadeRecommendedSettings } from "../../providers/cascade/settings.ts";
import { geminiLiveDiagnostics } from "../../providers/geminiLive/diagnostics.ts";
import { geminiLiveRecommendedSettings } from "../../providers/geminiLive/settings.ts";
import type { ScriptedMessage } from "../../providers/geminiLive/testing/scriptedSession.ts";
import {
  createProviderLedInput,
  sampleFarewell,
  sampleFarewellInput,
} from "../../runtime/testing/providerLedSamples.ts";
import { answer, type AsSent } from "../../runtime/testing/runtimeStub.ts";

let platform: Platform;
/** The bundled Workers: the test's caller, and Runtime's. */
let scripts: Readonly<{ caller: string; runtime: string }>;
let persistence: string;

/** The test's clock: far from the real one, so no alarm fires unless the test fires it. */
const clockStart = Date.UTC(2040, 0, 1);

function createPlatform() {
  return startPlatform({
    persist: persistence,
    workers: [
      {
        name: "caller",
        modules: [{ name: "caller.js", type: "ESModule", content: scripts.caller }],
        compatibilityDate: "2026-06-05",
        serviceBindings: { RUNTIME: "runtime" },
      },
      {
        name: "runtime",
        modules: [{ name: "runtime.js", type: "ESModule", content: scripts.runtime }],
        compatibilityDate: "2026-06-05",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: { RUN_CONTROLLER: "TestHost" },
        bindings: {
          OPENAI_API_KEY: "test-key",
          // The keys Gemini Live's and Cascade's recommended providers need, and TypeSafe's for
          // ordered steps' decision model, which their stand-ins never read.
          GEMINI_API_KEY: "test-key",
          SONIOX_API_KEY: "test-key",
          CEREBRAS_API_KEY: "test-key",
          TYPESAFE_API_KEY: "test-key",
          TEST_CLOCK_START: clockStart,
          // Cloudflare's version metadata, as the Runtime's `version_metadata` binding gives it.
          VERSION_METADATA: {
            id: "runtime-version-test",
            tag: "",
            timestamp: "2040-01-01T00:00:00Z",
          },
        },
      },
    ],
  });
}

/** One Worker of the composition, bundled from its typed entry module. */
async function bundle(entry: URL) {
  const result = await build({ ...platformBuildOptions, entryPoints: [fileURLToPath(entry.href)] });

  return result.outputFiles[0]?.text ?? "";
}

beforeAll(async () => {
  persistence = await mkdtemp(join(tmpdir(), "runtime-host-"));

  const [caller, runtime] = await Promise.all([
    bundle(new URL("./runtimeCaller.worker.testing.ts", import.meta.url)),
    bundle(new URL("./host.worker.testing.ts", import.meta.url)),
  ]);

  scripts = { caller, runtime };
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

  streamResponses.splice(0);
});

const providerLedSelection = {
  conversation: { id: "provider-led", version: 1 },
  execution: { id: "realtime", version: 1 },
};

type Selection = typeof providerLedSelection;

/** Instructions no model receives: this suite never reaches a provider. */
const withoutFarewellInput = (durationMs = 300_000) =>
  createProviderLedInput("<agent instructions>", "<finish description>", durationMs);

/** A Run's path on the local Runtime's own URL, which answers its reads on loopback alone. */
const controller = (runId: string, operation = "") =>
  `http://localhost/_runtime/controllers/${runId}${operation === "" ? "" : `/${operation}`}`;

/** The responses whose bodies are Runtime's event streams, held while their tests read them. */
const streamResponses: Response[] = [];

/**
 * One call of Runtime's method `method` over RPC, through the composition's caller: what the
 * method answered, as Alchemy's bridge sent it.
 */
async function rpc(method: string, args: readonly unknown[]): Promise<unknown> {
  const response = await platform.dispatchFetch(`https://runtime.test/rpc/${method}`, {
    method: "POST",
    body: JSON.stringify(args),
  });

  if (!response.ok) throw new Error(`${method}: ${await response.text()}`);

  if (response.headers.get("X-Runtime-Stream") === null) return response.json();
  streamResponses.push(response);

  return response.body;
}

/** Runtime's methods for its application, through Alchemy's typed stub, as Lab calls them. */
const runtime = makeRpcStub<AsSent<ApplicationRuntimeMethods>>(
  new Proxy(
    {},
    {
      get:
        (_target, method) =>
        (...args: readonly unknown[]) =>
          rpc(String(method), args),
    },
  ),
  { errors: [RuntimeRefused] },
);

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
      reasoning: Schema.Unknown,
    }),
  ),
  hangups: Schema.Array(Schema.String),
  /** The Run each hang-up was made for, whose safety identifier it carries: null for none. */
  hangupRuns: Schema.Array(Schema.NullOr(Schema.String)),
  writes: Schema.Array(Schema.Number),
  readiness: Schema.Array(Schema.Unknown),
  deliveries: Schema.Array(
    Schema.Struct({
      callback: Schema.String,
      body: Schema.Record(Schema.String, Schema.Unknown),
      at: Schema.Number,
    }),
  ),
  /** The delivery target each authorization and each delivery was given, in order. */
  targets: Schema.Array(Schema.Unknown),
  /**
   * Each record the Run recorded, as the local log was given it, from every life of its object, with
   * the rows the storage counted for the store's statements by then.
   */
  recorded: Schema.Array(
    Schema.Struct({
      at: Schema.Int,
      kind: Schema.String,
      payload: Schema.String,
      storeRows: Schema.Int,
    }),
  ),
  /** How many records the Run had recorded each time its log was told the Run settled. */
  flushes: Schema.Array(Schema.Int),
  /** The store's statements each transaction ran, one list per transaction, in order. */
  transactions: Schema.Array(Schema.Array(Schema.String)),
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

/** A Realtime Start, with the settings Realtime recommends, in English. */
function startBody<Input>(runId: string, selection: Selection, agentInput: Input) {
  return {
    runId,
    profile: "realtime-v1",
    selection,
    connection: {
      exchangeId: `exchange-${runId}`,
      input: { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
    },
    execution: { agentInput },
    startupExpiresAt: now + 30_000,
    executionSettings: realtimeRecommendedSettings,
    language: "en",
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
    for (let seen = -1; ;) {
      const sent = this.#sent.length;

      // The probe answers once the Runtime took in more than the test saw, all it was sent, or
      // stopped reading; a Runtime that does none of these for `stallMs` fails the wait.
      const answered = await probe(this.#runId, `side?sent=${String(sent)}&seen=${String(seen)}`, {
        signal: AbortSignal.timeout(stallMs),
      }).catch(() => {
        throw new Error(
          `the Runtime took in ${String(seen)} of ${String(sent)} events, then none for ${String(stallMs)} ms`,
        );
      });

      const side = sideSchema.pipe(read)(await answered.json());

      if (!side.open || side.takenIn >= sent) return side;
      seen = side.takenIn;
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

/** A made-up key of a real key's length, whose start tells it from the others. */
const fakeKey = (prefix: string) => `${prefix}${"fake-Key_0".repeat(4)}`;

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
  const stream = Effect.runPromise(runtime.openRunEvents(runId, { durationMs: "60000" })).then(
    // Locked as it arrives, so the garbage collector cannot cancel it (see openStreams).
    (events) => Stream.toReadableStream(events).getReader(),
  );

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
  language = "en",
  executionSettings: RealtimeExecutionSettings = realtimeRecommendedSettings,
) {
  const started = await answer(
    runtime.startRun({
      ...startBody(runId, selection, agentInput),
      diagnosticsContext,
      language,
      executionSettings,
    }),
  );

  expect(started).toMatchObject({ value: { acceptance: "accepted" } });
  const accepted = started;
  const openai = await OpenAi.connect(runId);
  const events = openEvents(runId);
  await expect.poll(async () => (await state(runId)).phase).toBe("starting");
  await answer(runtime.reportMediaReady(runId));
  await expect.poll(async () => (await state(runId)).phase).toBe("live");
  await openai.settle();

  return { openai, events, accepted };
}

/** The settings each `ws-media-v1` execution recommends, which its Starts here name. */
const wsMediaSettings = {
  "gemini-live": geminiLiveRecommendedSettings,
  cascade: cascadeRecommendedSettings,
} as const;

type WsMediaExecution = keyof typeof wsMediaSettings;

/** A `ws-media-v1` Start of `execution`, on its stand-in, with the settings it recommends. */
function wsMediaStartBody(runId: string, execution: WsMediaExecution) {
  return {
    runId,
    profile: "ws-media-v1",
    selection: {
      conversation: { id: "provider-led", version: 1 },
      execution: { id: execution, version: 1 },
    },
    connection: { exchangeId: `exchange-${runId}` },
    execution: { agentInput: withoutFarewellInput() },
    startupExpiresAt: now + 30_000,
    executionSettings: wsMediaSettings[execution],
    language: "en",
  };
}

/** The attachment token a `ws-media-v1` Start's answer gives. */
const attachmentTokenOf = (started: unknown) =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      value: Schema.Struct({ reply: Schema.Struct({ attachmentToken: Schema.String }) }),
    }),
  )(started).value.reply.attachmentToken;

/** A Run's media attachment upgrade, offering `protocols` as the page's WebSocket offers them. */
const attach = (runId: string, protocols: readonly string[] | null, origin?: string) =>
  platform.dispatchFetch(controller(runId, "attachment"), {
    headers: {
      Upgrade: "websocket",
      ...(protocols === null ? {} : { "Sec-WebSocket-Protocol": protocols.join(", ") }),
      ...(origin === undefined ? {} : { Origin: origin }),
    },
  });

/** Starts a Run over `ws-media-v1`: its attachment token, from the Start's answer. */
async function startOverWsMedia(runId: string, execution: WsMediaExecution) {
  const started = await answer(runtime.startRun(wsMediaStartBody(runId, execution)));

  expect(started).toMatchObject({ value: { acceptance: "accepted" } });

  return attachmentTokenOf(started);
}

/**
 * Start over `ws-media-v1`, the page's media attached with the Run's token and ready, as the page
 * attaches it: the Run is live on its execution's stand-in, or on the provider the test plays, once
 * `opened` had it open its session.
 */
async function goLiveOverWsMedia(
  runId: string,
  execution: WsMediaExecution,
  opened: () => Promise<unknown> = async () => undefined,
) {
  const token = await startOverWsMedia(runId, execution);
  await opened();
  const attached = await attach(runId, attachmentProtocols(token));
  const media = attached.webSocket;

  if (media === null) throw new Error(`no media attachment: ${String(attached.status)}`);
  media.accept();
  openSockets.push(media);
  await answer(runtime.reportMediaReady(runId));
  await expect.poll(async () => (await state(runId)).phase).toBe("live");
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
          source: payload.source,
          strategy: payload.strategy,
        },
      ];

    if (name === "runtime.controller_completed") return [{ name, completion: payload.completion }];

    return [{ name }];
  });

/** The version a record of each kind is at: the catalog's first, but for the kinds that moved on. */
function expectedVersion(kind: string): number {
  if (kind === "run.started") return 4;

  return [
    "run.summary",
    "realtime.provider_event_observed",
    "run.stored_state_undecodable",
    "run.write_failed",
    "runtime.start_failed",
    "runtime.publication_blocked",
    "runtime.publication_expired",
    "runtime.tool_call_handled",
  ].includes(kind)
    ? 3
    : 2;
}

describe("Realtime · the host on workerd", () => {
  it("Realtime · a Start is accepted with OpenAI's answer, and the Run goes live once the call connected and browser audio is ready", async () => {
    const runId = "host-e0";
    await setClock(runId, now);
    const { openai, accepted, events } = await goLive(
      runId,
      providerLedSelection,
      withoutFarewellInput(),
    );

    expect(accepted).toMatchObject({
      value: {
        runId,
        exchangeId: `exchange-${runId}`,
        acceptance: "accepted",
        reply: { sdp: "answer-sdp" },
        diagnostics: { sessionId: "rtc_host_e0" },
      },
    });

    // A Start repeated for the same exchange, as after a lost reply, gets the same answer and
    // its diagnostics, which the Lab page reads, and creates no second call.
    const repeated = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(repeated).toEqual(accepted);
    const { calls, commands, readiness } = await evidence(runId);
    // The call is created with the session the first view sets up, under the Start's settings,
    // those Realtime recommends: transcribing the participant in English, the Start's language,
    // ending turns with low eagerness and reasoning at low effort.
    expect(calls).toEqual([
      {
        instructions: { kind: "literal", text: "<agent instructions>" },
        tools: ["finish"],
        turnDetection: {
          type: "semantic_vad",
          eagerness: "low",
          createResponse: true,
          interruptResponse: false,
        },
        transcription: { model: "gpt-4o-mini-transcribe", language: "en" },
        reasoning: { effort: "low" },
      },
    ]);
    // The opening is asked for only once the Run is live.
    expect(commands.map(({ type }) => type)).toEqual(["response.create"]);
    expect(readiness).toEqual([{ runId, liveAt: now }]);

    openai.reply(openai.latest(), "<opening>");
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await settleEnding(runId, openai);
    expect((await evidence(runId)).hangups).toEqual(["rtc_host_e0"]);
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
      { name: "runtime.conversation_state", phase: "live", step: "conversation" },
      // The browser is told of the opening's dispatch once the Run is live, with the command's
      // type and id (#1170).
      { name: "session.control_sent" },
      {
        name: "runtime.ending",
        endReason: "participant_stopped",
        source: "browser_request",
        strategy: "hard_stop",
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

  it("Realtime · with browser audio ready before the side connection opens, the Run goes live once it opens and sends its opening through it", async () => {
    const runId = "host-late-side";
    await setClock(runId, now);

    const started = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(started).toMatchObject({ value: { acceptance: "accepted" } });
    await expect.poll(async () => (await evidence(runId)).sideAwaited).toBe(true);
    const events = openEvents(runId);
    await answer(runtime.reportMediaReady(runId));
    expect((await state(runId)).phase).toBe("starting");

    expect(await (await probe(runId, "open-side")).json()).toEqual({ opened: true });
    const openai = await OpenAi.connect(runId);
    await expect.poll(async () => (await state(runId)).phase).toBe("live");
    await openai.settle();
    expect((await evidence(runId)).commands.map(({ type }) => type)).toEqual(["response.create"]);
    expect((await state(runId)).phase).toBe("live");

    openai.reply(openai.latest(), "<opening>");
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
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

  it("Realtime · a side connection that opens after the Run completed is closed and carries nothing", async () => {
    const runId = "host-late-side-completed";
    await setClock(runId, now);
    await answer(runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())));
    await expect.poll(async () => (await evidence(runId)).sideAwaited).toBe(true);
    await answer(runtime.reportMediaReady(runId));
    await answer(runtime.stopFailedStart(runId));
    await expect
      .poll(async () => (await state(runId)).completion?.endReason)
      .toBe("runtime_failed");

    // The Run's end stopped the opening, so the driver releases the upgrade no attempt takes.
    expect(await (await probe(runId, "open-side")).json()).toEqual({ opened: true });
    await expect
      .poll(async () => (await evidence(runId)).closes)
      .toEqual(["sideband_restore_no_longer_allowed"]);
    expect((await evidence(runId)).commands).toEqual([]);
  });
});

describe("Realtime · endings through the host", () => {
  it("Realtime · once the result froze, one summary gives the Run's passes, every save the store made with its bytes and the rows the storage counted for it, and the gaps between each procedure's commands", async () => {
    const runId = "host-summary";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, sampleFarewellInput());
    const reply = openai.latest();
    openai.speak(reply, "<question asked>");
    openai.call(reply, "finish");
    openai.finish(reply, "<question asked>");
    openai.send({ type: "output_audio_buffer.stopped", response_id: reply });
    await openai.settle();
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await settleEnding(runId, openai);

    const records = await diagnostics(runId);
    const at = records.findIndex(({ type }) => type === "run.summary");

    const summary = Schema.Struct({
      passes: Schema.Number,
      driverMessages: Schema.Number,
      saves: Schema.Number,
      savedBytes: Schema.Number,
      largestSave: Schema.Number,
      sqlRowsWritten: Schema.Int,
      alarmRequests: Schema.Number,
      procedureGapCount: Schema.Number,
      procedureGaps: Schema.Array(
        Schema.Struct({ procedure: Schema.String, gapMs: Schema.Number, saves: Schema.Number }),
      ),
    }).pipe(read)(records[at]?.payload);

    const passes = records
      .slice(0, at)
      .filter(({ type }) => type === "run.pass")
      .map(({ payload }) =>
        Schema.Struct({ wrote: Schema.Boolean, bytes: Schema.Number }).pipe(read)(payload),
      );

    const written = passes.filter((pass) => pass.wrote);

    const started = Schema.Struct({ bytes: Schema.Number }).pipe(read)(
      records.find(({ type }) => type === "run.started")?.payload,
    );

    const row = async (table: string) =>
      Schema.Array(Schema.Struct({ row: Schema.String })).pipe(read)(
        await (await probe(runId, `row?table=${table}`)).json(),
      )[0]?.row.length ?? 0;

    // Besides the creation and each pass that wrote, Realtime keeps the call OpenAI named and the
    // answered Start, one save each.
    const kept = [await row("run_call"), await row("run_start")];

    // The opening's reply is the first procedure, the closing the second.
    const closingCommands = (await evidence(runId)).commands.filter((command) =>
      command.event_id?.startsWith("closing."),
    );

    expect({
      passes: summary.passes,
      saves: summary.saves,
      savedBytes: summary.savedBytes,
      largestSave: summary.largestSave,
      closingGaps: summary.procedureGaps.filter(({ procedure }) => procedure === "closing").length,
      listed: summary.procedureGaps.length,
    }).toEqual({
      passes: passes.length,
      saves: written.length + 3,
      savedBytes: [started.bytes, ...written.map((pass) => pass.bytes), ...kept].reduce(
        (sum, bytes) => sum + bytes,
        0,
      ),
      largestSave: Math.max(started.bytes, ...written.map((pass) => pass.bytes), ...kept),
      closingGaps: closingCommands.length - 1,
      listed: summary.procedureGapCount,
    });
    expect(closingCommands.length).toBeGreaterThan(1);

    // The storage's own count of the store's statements when the summary was recorded: more than one
    // row a save, with the tables it created, and none of the diagnostic log's.
    const { recorded } = await evidence(runId);
    const { storeRows } = recorded.find(({ kind }) => kind === "run.summary") ?? { storeRows: 0 };
    expect(summary.sqlRowsWritten).toBe(storeRows);
    expect(summary.sqlRowsWritten).toBeGreaterThan(summary.saves);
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

/** The rows of one of the Run's tables, as stored. */
async function rows(runId: string, table: string) {
  return Schema.Array(Schema.Struct({ row: Schema.String }))
    .pipe(read)(await (await probe(runId, `row?table=${table}`)).json())
    .map(({ row }) => row);
}

/** Rewrites the rows of one of the Run's tables behind the store's back, as `rewrite` makes them. */
async function rewriteRows(runId: string, table: string, rewrite: (row: string) => string) {
  const [row] = await rows(runId, table);
  await probe(runId, `row?table=${table}`, { method: "POST", body: rewrite(row ?? "") });
}

/** A stored row, its content read as JSON, whatever its table. */
const storedRowSchema = Schema.Struct({
  kind: Schema.String,
  version: Schema.Number,
  value: Schema.Record(Schema.String, Schema.Json),
});

/** A stored Start's row with settings its execution does not read: none of theirs. */
function withoutSettings(row: string) {
  const stored = storedRowSchema.pipe(read)(JSON.parse(row));

  return JSON.stringify({ ...stored, value: { ...stored.value, settings: {} } });
}

/** The record of the row that ended the Run as undecodable; undefined when none did. */
async function undecodableRow(runId: string) {
  return (await diagnostics(runId)).find(({ type }) => type === "run.stored_state_undecodable")
    ?.payload;
}

/** When the Run's stored failure says it ended. */
async function storedFailureAt(runId: string) {
  const [row] = await rows(runId, "run_failure");

  return loose({ value: loose({ at: Schema.Number }) }).pipe(read)(JSON.parse(row ?? "null")).value
    .at;
}

/** The results the receiver got, in order. */
function completions(delivered: (typeof evidenceSchema)["Type"]) {
  return delivered.deliveries.flatMap(({ callback, body }) =>
    callback === "completeRun" ? [body] : [],
  );
}

/**
 * The result of a Run ended because its stored state no longer decodes, ended when its failure was
 * stored, its usage unknown: lost once the Run got its call, and failed to start before.
 */
function failedResultOf(runId: string, endedAt: number, outcome: "failed_to_start" | "lost") {
  return {
    runId,
    outcome,
    endedAt,
    runtimeUsage: { completeness: "incomplete", observations: [] },
    runtimeVersion: "runtime-version-test",
  };
}

/**
 * Every record the Run recorded, in the order recorded, as the log was given it: its kind and its
 * payload's JSON.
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

describe("Realtime · the participant's language through the host", () => {
  it("Realtime · a Start in French, whatever its tag's case, creates its call transcribing the participant in French", async () => {
    const transcriptions = [];

    for (const [runId, language] of [
      ["host-language-french", "fr"],
      ["host-language-french-upper", "FR"],
    ] as const) {
      await setClock(runId, now);

      const { openai } = await goLive(
        runId,
        providerLedSelection,
        withoutFarewellInput(),
        undefined,
        language,
      );

      transcriptions.push((await evidence(runId)).calls.map(({ transcription }) => transcription));
      await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
      await settleEnding(runId, openai);
    }

    expect(transcriptions).toEqual([
      [{ model: "gpt-4o-mini-transcribe", language: "fr" }],
      [{ model: "gpt-4o-mini-transcribe", language: "fr" }],
    ]);
  });

  it("Realtime · a Start naming a language Realtime does not support, or no language tag, is refused, naming it, before any call", async () => {
    const answers = [];

    for (const [runId, language] of [
      ["host-language-german", "de"],
      ["host-language-regional", "fr-FR"],
      ["host-language-word", "english"],
      ["host-language-number", 42],
    ] as const) {
      await setClock(runId, now);

      const refused = await answer(
        runtime.startRun({
          ...startBody(runId, providerLedSelection, withoutFarewellInput()),
          language,
        }),
      );

      answers.push({ answer: refused, calls: (await evidence(runId)).calls });
    }

    // A language that is no tag is refused with the Start; one Realtime does not support, by
    // Realtime, whose refusal names the Run and the exchange, as each refusal of a read Start does.
    const refused = (error: string, runId?: string) => ({
      answer: {
        refused: {
          status: 400,
          error,
          acceptance: "not_accepted",
          ...(runId === undefined ? {} : { runId, exchangeId: `exchange-${runId}` }),
        },
      },
      calls: [],
    });

    expect(answers).toEqual([
      refused("unsupported_language:de", "host-language-german"),
      refused("unsupported_language:fr-FR", "host-language-regional"),
      refused("invalid_language"),
      refused("invalid_language"),
    ]);
  });
});

describe("Realtime · the Start's execution settings through the host", () => {
  it("Realtime · a Start's reasoning effort is one of Realtime's settings: its call reasons at that effort, and at none for `none`", async () => {
    const reasoning = [];

    for (const effort of ["high", "none"] as const) {
      const runId = `host-reasoning-${effort}`;
      await setClock(runId, now);

      const { openai } = await goLive(
        runId,
        providerLedSelection,
        withoutFarewellInput(),
        undefined,
        undefined,
        { ...realtimeRecommendedSettings, reasoningEffort: effort },
      );

      reasoning.push((await evidence(runId)).calls.map((call) => call.reasoning));
      await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
      await settleEnding(runId, openai);
    }

    expect(reasoning).toEqual([[{ effort: "high" }], [null]]);
  });

  it("Realtime · a Start without every one of Realtime's settings, or with a reasoning effort beside them, is refused before any call", async () => {
    const { reasoningEffort: _effort, ...withoutReasoning } = realtimeRecommendedSettings;
    const answers = [];

    for (const [runId, fields] of [
      ["host-settings-none", { executionSettings: undefined }],
      ["host-settings-partial", { executionSettings: withoutReasoning }],
      [
        "host-settings-unknown",
        { executionSettings: { ...realtimeRecommendedSettings, temperature: 0.8 } },
      ],
      [
        "host-settings-out-of-range",
        { executionSettings: { ...realtimeRecommendedSettings, speed: 2 } },
      ],
      ["host-settings-beside", { reasoningEffort: "high" }],
    ] as const) {
      await setClock(runId, now);

      const refused = await answer(
        runtime.startRun({
          ...startBody(runId, providerLedSelection, withoutFarewellInput()),
          ...fields,
        }),
      );

      answers.push({ answer: refused, calls: (await evidence(runId)).calls });
    }

    // A Start without settings, or with a field it does not name, is refused with the Start;
    // settings Realtime does not take, by Realtime, whose refusal names the Run and the exchange.
    const refusedAs = (error: string, runId?: string) => ({
      answer: {
        refused: {
          status: 400,
          error,
          acceptance: "not_accepted",
          ...(runId === undefined ? {} : { runId, exchangeId: `exchange-${runId}` }),
        },
      },
      calls: [],
    });

    expect(answers).toEqual([
      refusedAs("invalid_execution_settings"),
      refusedAs("invalid_execution_settings", "host-settings-partial"),
      refusedAs("invalid_execution_settings", "host-settings-unknown"),
      refusedAs("invalid_execution_settings", "host-settings-out-of-range"),
      refusedAs("invalid_runtime_start_request"),
    ]);
  });

  it("Realtime · a Start is authorized for, and delivers to, the one application Runtime binds, under the target Runtime gives it for its run id", async () => {
    const runId = "host-application-target";
    await setClock(runId, now);

    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await settleEnding(runId, openai);

    const { targets, readiness, deliveries } = await evidence(runId);
    const given = { integration: "application", context: { runId } };

    expect(deliveries.map(({ callback }) => callback)).toContain("completeRun");
    expect(targets).toEqual([given, ...readiness.map(() => given), ...deliveries.map(() => given)]);
  });

  it("Realtime · a Start that names a delivery target is refused before any call: Runtime gives each Start its one application's", async () => {
    const runId = "host-named-target";
    await setClock(runId, now);

    const refused = await answer(
      runtime.startRun({
        ...startBody(runId, providerLedSelection, withoutFarewellInput()),
        deliveryTarget: { integration: "lab", context: { runId } },
      }),
    );

    expect({ answer: refused, calls: (await evidence(runId)).calls }).toEqual({
      answer: {
        refused: {
          status: 400,
          error: "invalid_runtime_start_request",
          acceptance: "not_accepted",
        },
      },
      calls: [],
    });
  });
});

describe("Realtime · the turn detection's eagerness through the host", () => {
  it("Realtime · a Start that chooses its eagerness creates its call with it, not the default", async () => {
    const turnDetections = [];

    for (const eagerness of ["medium", "high"] as const) {
      const runId = `host-eagerness-${eagerness}`;
      await setClock(runId, now);

      const { openai } = await goLive(
        runId,
        providerLedSelection,
        withoutFarewellInput(),
        undefined,
        undefined,
        { ...realtimeRecommendedSettings, semanticVadEagerness: eagerness },
      );

      turnDetections.push((await evidence(runId)).calls.map(({ turnDetection }) => turnDetection));
      await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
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

describe("Realtime · the voice Gate's test options through the host", () => {
  it("Realtime · under the Gate's options a Run offers OpenAI no tools, OpenAI starts its replies itself, and the Run records the options", async () => {
    const runId = "host-gate";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    expect(
      (await evidence(runId)).calls.map(({ tools, turnDetection }) => ({
        tools,
        createResponse: Schema.Struct({ createResponse: Schema.Boolean }).pipe(read)(turnDetection)
          .createResponse,
      })),
    ).toEqual([{ tools: [], createResponse: true }]);
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await settleEnding(runId, openai);

    expect(
      (await diagnosticRecords(runId))
        .filter((record) => record.type === "gate.test_options")
        .map(({ payloadJson }) => Schema.Json.pipe(read)(JSON.parse(payloadJson))),
    ).toEqual([{ noTools: true }]);
  });
});

describe("Realtime · restarts and storage", () => {
  it("Realtime · a restart while live ends the Run with runtime_failed and hangs up that exact call", async () => {
    const runId = "host-e6";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    openai.reply(openai.latest(), "<opening>");
    await openai.settle();

    await restartRuntime();
    await setClock(runId, now + 1_000);
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_host_e6"]);
    // The restored Run hangs its call up as its own.
    expect((await evidence(runId)).hangupRuns).toEqual([runId]);
  }, 15_000);

  it("Realtime · a restart while the execution is still connecting hangs up the call created before it", async () => {
    const runId = "host-connecting";
    await setClock(runId, now);

    const started = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(started).toMatchObject({ value: { acceptance: "accepted" } });

    await restartRuntime();
    await setClock(runId, now + 1_000);
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_host_connecting"]);
    // The call created before the restart is hung up as the Run's own.
    expect((await evidence(runId)).hangupRuns).toEqual([runId]);
  }, 15_000);

  it("Realtime · a side connection lost while live ends the Run as runtime_failed, with no reconnection, and the call is hung up", async () => {
    const runId = "host-lost";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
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
   * A reply OpenAI fails on its own while live records `runtime.live_degraded`
   * as a session message naming the reply's status; a farewell's closing reply that OpenAI cancels or
   * fails after its audio began records none, and the conversation is interrupted, the reason kept,
   * with `closing_response_failed` then `post_end_output_leaked`; a failed finishing reply without a farewell
   * records none either. These Runs' Starts name no diagnostics context, which the records would
   * otherwise begin with (#1156).
   */
  it("Realtime · a reply OpenAI fails on its own while live records the live degradation; a farewell's closing reply it cancels or fails, or a finishing reply without a farewell it fails, records none, and the closing reply's failure interrupts the conversation with its warnings", async () => {
    const degradations = async (runId: string) =>
      (await diagnostics(runId)).filter(({ type }) => type === "runtime.live_degraded");

    const live = "host-reply-failed";
    await setClock(live, now);
    const opened = await goLive(live, providerLedSelection, withoutFarewellInput());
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
          errorText: "agent_response_failed",
          degradationKind: "session_message",
          sessionId: "rtc_host_reply_failed",
        },
      },
    ]);
    // A Run that never entered closing records no closing assessment.
    expect(
      (await diagnosticRecords(live)).filter(
        ({ type }) => type === "conversation.closing_assessment",
      ),
    ).toEqual([]);

    const closings = [];

    for (const status of ["cancelled", "failed"] as const) {
      const runId = `host-closing-${status}`;
      await setClock(runId, now);
      const { openai } = await goLive(runId, providerLedSelection, sampleFarewellInput());
      openai.reply(openai.latest(), "<question>");
      openai.turn("item-1", "<answer>");
      await openai.settle();
      const answered = openai.latest();
      openai.call(answered, "finish");
      openai.finish(answered, "");
      await openai.settle();
      const closing = openai.latest();
      openai.speak(closing, sampleFarewell);
      openai.send(
        {
          type: "response.output_audio_transcript.done",
          response_id: closing,
          transcript: sampleFarewell,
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

    // A finishing reply without a farewell that OpenAI fails on its own records none either.
    const finishing = "host-finishing-failed";
    await setClock(finishing, now);
    const plain = await goLive(finishing, providerLedSelection, withoutFarewellInput());
    const last = plain.openai.latest();
    plain.openai.speak(last, "<thanks>");
    plain.openai.call(last, "finish");
    await plain.openai.settle();
    plain.openai.send({ type: "response.done", response: { id: last, status: "failed" } });
    await settleEnding(finishing, plain.openai);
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
    expect(
      (await diagnosticRecords(finishing))
        .filter(({ type }) => type === "conversation.closing_assessment")
        .map(({ payloadJson }) =>
          providerLedDiagnostics["conversation.closing_assessment"].pipe(read)(
            JSON.parse(payloadJson),
          ),
        ),
    ).toEqual([
      {
        warnings: ["agent_output_not_fully_delivered"],
        finalizedAt: (await storedLifecycle(finishing)).delivery?.frozenAt,
        endReason: "agent_requested_end",
      },
    ]);
  });

  it("Realtime · a pass whose write fails sends none of its commands, records the failure by its class and tells the log before its object resets, and the Run ends through the restart path", async () => {
    const runId = "host-write";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    const reply = openai.latest();
    openai.speak(reply, "<question being asked>");
    await openai.settle();
    const before = (await evidence(runId)).commands.length;

    await probe(runId, "fail-next-write");
    // Stop's pass would cancel the reply and settle the answer: its write fails first.
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));

    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    expect((await evidence(runId)).commands.slice(before)).toEqual([]);
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_host_write"]);

    // The failure is named by the SQLite code the storage gave, never by its words; and the log was
    // told before the object reset, so before the restart that ended the Run was recorded.
    const { recorded, flushes } = await evidence(runId);
    const failedAt = recorded.findIndex(({ kind }) => kind === "run.write_failed");
    const restartedAt = recorded.findIndex(({ kind }) => kind === "run.restarted");

    expect(JSON.parse(recorded[failedAt]?.payload ?? "null")).toEqual({ message: "sqlite_full" });
    expect(restartedAt).toBeGreaterThan(failedAt);
    expect(flushes.filter((count) => count > failedAt && count <= restartedAt)).toHaveLength(1);
    expect(JSON.stringify(recorded)).not.toContain("<what the participant said");
  });

  it("Realtime · production's line of a pass whose write failed names the failure by its class, never by the storage's words", async () => {
    const runId = "host-write-production-log";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    openai.speak(openai.latest(), "<question being asked>");
    await openai.settle();

    await probe(runId, "fail-next-write");
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    expect(await state(runId)).toMatchObject({ completion: { endReason: "runtime_failed" } });

    const lines = await telemetry(runId);
    expect(
      lines
        .filter(({ entry }) => entry.kind === "run.write_failed")
        .map(({ stream, entry }) => ({
          stream,
          version: entry.version,
          payload: entry.payload,
        })),
    ).toEqual([{ stream: "error", version: 3, payload: { message: "sqlite_full" } }]);
    expect(JSON.stringify(lines)).not.toContain("<what the participant said");
  });

  it("Realtime · a stored row of an unknown version ends the Run as runtime_failed, with a diagnostic naming it, hangs up its call and delivers its result to the Start's receiver", async () => {
    const runId = "host-version";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    await rewriteRows(runId, "run_lifecycle", (row) => row.replace('"version":1', '"version":99'));

    await restartRuntime();
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });

    const undecodable = await undecodableRow(runId);
    expect(undecodable).toMatchObject({ kind: "lifecycle", version: "99" });
    expect(undecodable?.reason).toEqual(expect.stringContaining("version"));
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_host_version"]);
    // Its envelope still reads, so its call is hung up as the Run's own.
    expect((await evidence(runId)).hangupRuns).toEqual([runId]);

    // Its Lifecycle does not decode, so the result vouches for neither its going live nor a
    // transcript. Its call is stored, so it may have gone live: Runtime lost it.
    await expect
      .poll(async () => completions(await evidence(runId)))
      .toEqual([failedResultOf(runId, await storedFailureAt(runId), "lost")]);
  }, 15_000);

  it("Realtime · a live Run whose Start no longer decodes still hangs up its exact call as its own, and delivers its result to its receiver, both as its envelope names them", async () => {
    const runId = "host-undecodable-start";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    const envelope = await rows(runId, "run_envelope");
    const authorized = (await evidence(runId)).targets.length;

    await rewriteRows(runId, "run_start", (row) => row.replace('"version":1', '"version":3'));
    await probe(runId, "evict");

    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    expect(await undecodableRow(runId)).toMatchObject({ kind: "start", version: "3" });
    const result = failedResultOf(runId, await storedFailureAt(runId), "lost");
    await expect.poll(async () => completions(await evidence(runId))).toEqual([result]);
    await expect
      .poll(async () => (await evidence(runId)).hangups)
      .toEqual(["rtc_host_undecodable_start"]);
    const { hangupRuns, targets } = await evidence(runId);
    expect({ hangupRuns, target: targets.slice(authorized) }).toEqual({
      hangupRuns: [runId],
      target: [{ integration: "application", context: { runId } }],
    });

    // What the Run's creation stored of it, which nothing since has changed.
    expect(await rows(runId, "run_envelope")).toEqual(envelope);
    expect(envelope.map((row): unknown => JSON.parse(row))).toEqual([
      {
        kind: "envelope",
        version: 1,
        value: {
          runId,
          executionId: "realtime",
          deliveryTarget: { integration: "application", context: { runId } },
          workerVersion: "runtime-version-test",
          createdAt: now,
        },
      },
    ]);
  }, 15_000);

  it("Realtime · a live Run whose Start's settings no longer decode as Realtime reads them ends as runtime_failed, naming its Start, hangs up its exact call and delivers its result, both as its envelope names them", async () => {
    const runId = "host-undecodable-settings";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    const authorized = (await evidence(runId)).targets.length;

    // The Start's row still decodes: only its execution's settings do not.
    await rewriteRows(runId, "run_start", withoutSettings);
    await evict(runId);

    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    const undecodable = await undecodableRow(runId);
    expect(undecodable).toMatchObject({ kind: "start", version: "1" });
    expect(undecodable?.reason).toEqual(expect.stringContaining('["model"]'));
    const result = failedResultOf(runId, await storedFailureAt(runId), "lost");
    await expect.poll(async () => completions(await evidence(runId))).toEqual([result]);
    await expect
      .poll(async () => (await evidence(runId)).hangups)
      .toEqual(["rtc_host_undecodable_settings"]);
    const { hangupRuns, targets } = await evidence(runId);
    expect({ hangupRuns, target: targets.slice(authorized) }).toEqual({
      hangupRuns: [runId],
      target: [{ integration: "application", context: { runId } }],
    });

    // Its failure is stored: its object's next life answers as the failed Run, and sends no other.
    await evict(runId);
    expect(await state(runId)).toMatchObject({ completion: { endReason: "runtime_failed" } });
    expect({
      failures: (await rows(runId, "run_failure")).length,
      results: completions(await evidence(runId)),
      hangups: (await evidence(runId)).hangups,
    }).toEqual({ failures: 1, results: [result], hangups: ["rtc_host_undecodable_settings"] });
  }, 15_000);

  it("Realtime · a Run whose envelope no longer decodes is reported by it, and its Start names it still: its call is hung up as its own and its result delivered", async () => {
    const runId = "host-undecodable-envelope";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    await rewriteRows(runId, "run_envelope", (row) => row.replace('"version":1', '"version":2'));
    await probe(runId, "evict");

    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    const undecodable = await undecodableRow(runId);
    expect(undecodable).toMatchObject({ kind: "envelope", version: "2" });
    expect(undecodable?.reason).toEqual(expect.stringContaining("version"));
    const result = failedResultOf(runId, await storedFailureAt(runId), "lost");
    await expect.poll(async () => completions(await evidence(runId))).toEqual([result]);
    await expect
      .poll(async () => (await evidence(runId)).hangups)
      .toEqual(["rtc_host_undecodable_envelope"]);
    expect((await evidence(runId)).hangupRuns).toEqual([runId]);
  }, 15_000);

  it("Realtime · a Run whose envelope names a delivery target with no integration is reported by it, and its Start names it still: its result goes to the Start's target", async () => {
    const runId = "host-unnamed-integration";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    const authorized = (await evidence(runId)).targets.length;
    await rewriteRows(runId, "run_envelope", (row) =>
      row.replace('"integration":"application"', '"integration":""'),
    );
    await evict(runId);

    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    const undecodable = await undecodableRow(runId);
    expect(undecodable).toMatchObject({ kind: "envelope", version: "1" });
    expect(undecodable?.reason).toEqual(expect.stringContaining('["integration"]'));
    const result = failedResultOf(runId, await storedFailureAt(runId), "lost");
    await expect.poll(async () => completions(await evidence(runId))).toEqual([result]);
    expect((await evidence(runId)).targets.slice(authorized)).toEqual([
      { integration: "application", context: { runId } },
    ]);
    await expect
      .poll(async () => (await evidence(runId)).hangups)
      .toEqual(["rtc_host_unnamed_integration"]);
  }, 15_000);

  it("Realtime · a Run neither whose envelope nor whose Start decodes still hangs up its exact call, and delivers nothing, since nothing says to whom", async () => {
    const runId = "host-unnamed";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());

    for (const table of ["run_envelope", "run_start"]) await rewriteRows(runId, table, () => "{");

    await probe(runId, "evict");
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    await expect.poll(async () => (await evidence(runId)).hangups).toEqual(["rtc_host_unnamed"]);
    // Nothing names the Run any more, so its hang-up names none either.
    expect((await evidence(runId)).hangupRuns).toEqual([null]);
    expect(await undecodableRow(runId)).toMatchObject({ kind: "envelope" });
    expect(completions(await evidence(runId))).toEqual([]);
  }, 15_000);

  it.each([
    ["Start no longer decodes", "host-sealed", ["run_start"]],
    ["Start and envelope no longer decode", "host-sealed-unnamed", ["run_start", "run_envelope"]],
  ] as const)(
    "Realtime · a Run whose %s seals its object: it answers as the failed Run, stores no fence and takes no Start, also after its object restarts",
    async (_what, runId, broken) => {
      await setClock(runId, now);
      await goLive(runId, providerLedSelection, withoutFarewellInput());

      for (const table of broken) await rewriteRows(runId, table, () => "{");

      await probe(runId, "evict");

      for (const life of ["first", "after a restart"]) {
        expect({ life, state: await state(runId) }).toMatchObject({
          life,
          state: { phase: "ended", completion: { outcome: "failed", endReason: "runtime_failed" } },
        });
        expect(await (await probe(runId, "acceptance")).json()).toBe("accepted");

        const restarted = await answer(
          runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
        );

        expect(restarted).toEqual({
          refused: {
            status: 409,
            runId,
            exchangeId: `exchange-${runId}`,
            acceptance: "accepted",
            error: "runtime_controller_run_failed",
          },
        });
        expect({
          fence: await rows(runId, "run_fence"),
          start: await rows(runId, "run_start"),
          failures: (await rows(runId, "run_failure")).length,
          calls: (await evidence(runId)).calls.length,
        }).toEqual({ fence: [], start: ["{"], failures: 1, calls: 1 });
        await probe(runId, "evict");
      }
    },
    15_000,
  );

  it("Realtime · a failed Run's result that its receiver refuses for now goes again when the alarm wakes, at the retry's wait", async () => {
    const runId = "host-failed-retry";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    await rewriteRows(runId, "run_lifecycle", () => "{");
    await probe(runId, "receiver?answers=unavailable");
    await probe(runId, "evict");

    expect(await state(runId)).toMatchObject({ phase: "ended" });
    const failedAt = await storedFailureAt(runId);
    const result = failedResultOf(runId, failedAt, "lost");
    await expect.poll(async () => completions(await evidence(runId))).toEqual([result]);
    await expect.poll(async () => (await evidence(runId)).alarmAt).toBe(failedAt + 2_000);

    await probe(runId, "receiver?answers=stores");
    await advance(runId, 2_000);

    // Delivered, it is not sent again: the alarm is left to the object's purge, 7 days on.
    expect(completions(await evidence(runId))).toEqual([result, result]);
    await expect
      .poll(async () => (await evidence(runId)).alarmAt)
      .toBe(failedAt + 2_000 + purgeTtlMs);
  }, 15_000);

  it("Realtime · a failed Run's result whose delivery fails with a defect is never left in flight: it goes again at each retry's wait, then expires and settles, leaving the object to its purge", async () => {
    const runId = "host-failed-defect";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    await rewriteRows(runId, "run_lifecycle", () => "{");
    await probe(runId, "receiver?answers=defect");
    await evict(runId);

    expect(await state(runId)).toMatchObject({ phase: "ended" });
    const failedAt = await storedFailureAt(runId);
    const result = failedResultOf(runId, failedAt, "lost");
    await expect.poll(async () => completions(await evidence(runId))).toEqual([result]);
    // Failed for now, it is due again at the retry's wait.
    await expect.poll(async () => (await evidence(runId)).alarmAt).toBe(failedAt + 2_000);

    // Each attempt fails the same way, at waits of 2, 4 and 8 s, until the next would come 30 s
    // or more after the failure: the fifth, 22 s after it.
    for (const wait of [2_000, 4_000, 8_000, 8_000]) await advance(runId, wait);

    expect(completions(await evidence(runId))).toEqual([result, result, result, result, result]);
    expect(
      (await diagnostics(runId)).find(({ type }) => type === "runtime.publication_expired")
        ?.payload,
    ).toMatchObject({
      cutoffAt: failedAt + 30_000,
      attemptCount: 5,
      lastError: "delivery_defect",
    });
    await expect.poll(async () => settledAt(runId)).toEqual([failedAt + 22_000]);
    await expect
      .poll(async () => (await evidence(runId)).alarmAt)
      .toBe(failedAt + 22_000 + purgeTtlMs);
  }, 15_000);

  it("Realtime · a Run whose Lifecycle no longer decodes and that never got its call delivers a failed-start result: it never went live", async () => {
    const runId = "host-undecodable-refused-call";
    await setClock(runId, now);
    await probe(runId, "receiver?answers=unavailable");

    const refused = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(refused).toMatchObject({ refused: { acceptance: "accepted" } });
    expect({
      lifecycle: (await rows(runId, "run_lifecycle")).length,
      calls: await rows(runId, "run_call"),
    }).toEqual({ lifecycle: 1, calls: [] });
    // Its own result, which its receiver refuses for now, is still to deliver.
    const sent = async () => completions(await evidence(runId));
    await expect.poll(async () => (await sent()).length).toBe(1);

    await probe(runId, "receiver?answers=stores");
    await setClock(runId, now + 1_000);
    await rewriteRows(runId, "run_lifecycle", () => "{");
    await probe(runId, "evict");

    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    const failedAt = await storedFailureAt(runId);
    await expect
      .poll(async () => (await sent()).slice(1))
      .toEqual([failedResultOf(runId, failedAt, "failed_to_start")]);
  }, 15_000);

  it("Realtime · a Run whose call row no longer decodes delivers a lost result and hangs up nothing; a later life of its object sends the same one until its delivery settles, and none after", async () => {
    const runId = "host-undecodable-call";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    await rewriteRows(runId, "run_call", () => "{");
    await probe(runId, "receiver?answers=unavailable");
    await probe(runId, "evict");

    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    expect(await undecodableRow(runId)).toMatchObject({ kind: "call" });
    const result = failedResultOf(runId, await storedFailureAt(runId), "lost");
    await expect.poll(async () => completions(await evidence(runId))).toEqual([result]);
    expect(await settledAt(runId)).toEqual([]);

    // Its stored failure decodes in the object's next life, and its stored call still says it got
    // its call, while the delivery's time allows.
    await probe(runId, "receiver?answers=stores");
    await setClock(runId, now + 1_000);
    await probe(runId, "evict");
    expect(await state(runId)).toMatchObject({ phase: "ended" });
    await expect.poll(async () => completions(await evidence(runId))).toEqual([result, result]);
    await expect.poll(async () => settledAt(runId)).toEqual([now]);

    await probe(runId, "evict");
    await advance(runId, 2_000);
    expect(completions(await evidence(runId))).toEqual([result, result]);
    expect((await evidence(runId)).hangups).toEqual([]);
  }, 15_000);

  it.each([
    ["Start", "host-settled-start", "run_start", () => "{"],
    ["Lifecycle", "host-settled-lifecycle", "run_lifecycle", () => "{"],
    ["envelope", "host-settled-envelope", "run_envelope", () => "{"],
    ["Start's settings", "host-settled-settings", "run_start", withoutSettings],
  ] as const)(
    "Realtime · a Run whose result was already delivered sends no other, and hangs up no call, once its %s no longer decodes, in that life of its object or a later one",
    async (_what, runId, table, rewrite) => {
      await answeredAndStopped(runId);
      const { deliveries: delivered, hangups } = await evidence(runId);
      const [completed] = completions(await evidence(runId));
      expect(completed).toMatchObject({ outcome: "completed" });
      expect(await settledAt(runId)).toEqual([now]);

      await rewriteRows(runId, table, rewrite);
      await setClockAsleep(now + 5_000);

      for (const _life of ["first", "second"]) {
        await evict(runId);
        // It answers as the failed Run it is now, and an alarm past the whole retry window is due
        // nothing. Its call ended with it: OpenAI is not asked to hang it up again.
        expect(await state(runId)).toMatchObject({
          phase: "ended",
          completion: { outcome: "failed", endReason: "runtime_failed" },
        });
        await advance(runId, 60_000);
        const after = await evidence(runId);
        expect({ deliveries: after.deliveries, hangups: after.hangups }).toEqual({
          deliveries: delivered,
          hangups,
        });
      }
    },
    15_000,
  );

  it("Realtime · the pass that settles a Run's delivery stores its settled marker in the transaction that stores its Lifecycle", async () => {
    const runId = "host-settling-pass";
    await answeredAndStopped(runId);
    expect(await settledAt(runId)).toEqual([now]);

    const settling = (await evidence(runId)).transactions.filter((ran) =>
      ran.some((query) => query.includes("run_settled")),
    );

    expect(settling).toEqual([
      [
        "CREATE TABLE IF NOT EXISTS run_settled (id INTEGER PRIMARY KEY CHECK (id = 1), settled_at INTEGER NOT NULL)",
        "INSERT OR REPLACE INTO run_lifecycle (id, row) VALUES (1, ?)",
        "INSERT OR IGNORE INTO run_settled (id, settled_at) VALUES (1, ?)",
      ],
    ]);
    expect(await storedLifecycle(runId)).toMatchObject({ phase: "delivered" });
  }, 15_000);

  it("Realtime · a lost result its receiver refuses as a conflict, holding another it had stored, is recorded as blocked, with no retry", async () => {
    const runId = "host-lost-conflict";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    // The Run's own result never reads as stored, so its delivery is still pending.
    await probe(runId, "receiver?answers=unreachable");
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).delivery?.attempts).toBe(1);
    const before = completions(await evidence(runId)).length;

    await probe(runId, "receiver?answers=refuses");
    await rewriteRows(runId, "run_lifecycle", () => "{");
    await probe(runId, "evict");

    expect(await state(runId)).toMatchObject({ phase: "ended" });
    const lost = failedResultOf(runId, await storedFailureAt(runId), "lost");
    const sentSince = async () => completions(await evidence(runId)).slice(before);
    await expect.poll(sentSince).toEqual([lost]);
    await expect
      .poll(
        async () =>
          (await diagnostics(runId)).find(({ type }) => type === "runtime.publication_blocked")
            ?.payload,
      )
      .toMatchObject({ error: "callback_http_409" });

    // No retry is due: an alarm past the whole retry window sends nothing more.
    await advance(runId, 60_000);
    expect(await sentSince()).toEqual([lost]);
    expect(await settledAt(runId)).toHaveLength(1);
  }, 15_000);

  it("Realtime · over a long conversation each pass writes once, and the bytes per pass stay flat as turns accumulate", async () => {
    const runId = "host-long";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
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
      .filter(({ type }) => type === "run.pass")
      .map(({ payload }) => payload);

    expect(passes.filter((pass) => pass.wrote === true).length).toBe(
      (await evidence(runId)).writes.length,
    );
  }, 15_000);
});

describe("Realtime · a live Run over a deploy that moved the version of its tables", () => {
  /** The version each row of one of the Run's tables was written at. */
  const versions = async (runId: string, table: string) =>
    (await rows(runId, table)).map(
      (row) => Schema.Struct({ version: Schema.Number }).pipe(read)(JSON.parse(row)).version,
    );

  it("Realtime · the next release, each of its tables one version on, ends it by its restart, its call hung up and every word delivered, and rewrites none of the rows it read (Invariant 4)", async () => {
    const runId = "host-next-release";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    const liveAt = now;
    openai.reply(openai.latest(), "<the opening question>");
    openai.turn("item-1", "<the first answer>");
    openai.turn("item-2", "<and its last words>");
    await openai.settle();

    // The rows a restart reads and never rewrites, the Record's last, to which it adds its own.
    const kept = ["run_envelope", "run_start", "run_call", "run_record"] as const;
    const stored = () => Promise.all(kept.map((table) => rows(runId, table)));
    const before = await stored();

    await probe(runId, "next-release?on=1");
    await evict(runId);
    await setClockAsleep(now + 1_000);
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    await expect.poll(async () => completions(await evidence(runId)).length).toBe(1);

    // Every word this release stored is in the transcript, as the Run would have delivered it.
    const snapshot = await createRuntimeTranscriptSnapshot(3, {
      turns: [
        {
          role: "conversationAgent",
          text: "<the opening question>",
          step: "conversation",
          outputId: "reply-1",
          replyId: "resp-1",
          cut: false,
          outputTokens: 10,
        },
        ...["<the first answer>", "<and its last words>"].map((text, index) => ({
          role: "participant" as const,
          text,
          step: "conversation",
          commitId: `item-${String(index + 1)}`,
          ignored: false,
        })),
      ],
    });
    const { deliveries, hangups, hangupRuns } = await evidence(runId);
    expect(deliveries.slice(-2)).toMatchObject([
      { callback: "recordTranscript", body: { runId, snapshot } },
      {
        callback: "completeRun",
        body: {
          runId,
          outcome: "interrupted",
          reason: "runtime_failed",
          liveAt,
          transcriptSnapshot: { digest: snapshot.digest, turnCount: 3 },
          runtimeVersion: "runtime-version-test",
        },
      },
    ]);
    expect({ hangups, hangupRuns }).toEqual({
      hangups: ["rtc_host_next_release"],
      hangupRuns: [runId],
    });
    expect(await undecodableRow(runId)).toBeUndefined();

    // The rows read are as this release wrote them, and those the restart wrote the next one's.
    const [envelope, start, call, record = []] = before;
    const added = (await versions(runId, "run_record")).slice(record.length);
    const after = await stored();
    expect(after).toEqual([
      envelope,
      start,
      call,
      [...record, ...(after[3] ?? []).slice(record.length)],
    ]);
    expect(new Set(added)).toEqual(new Set([2]));
    expect(await versions(runId, "run_lifecycle")).toEqual([2]);

    // Its next life there reads the rows of both versions, and has nothing left to do.
    await evict(runId);
    expect(await state(runId)).toMatchObject({ completion: { endReason: "runtime_failed" } });
    expect((await evidence(runId)).deliveries).toEqual(deliveries);
    expect(await undecodableRow(runId)).toBeUndefined();
  }, 15_000);

  it("Realtime · going back to this release from the next, whose rows it does not read, ends it loudly, and tells the receiver its envelope names that it was lost (Invariant 5)", async () => {
    const runId = "host-back-from-next-release";
    await probe(runId, "next-release?on=1");
    await evict(runId);
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    expect(await versions(runId, "run_start")).toEqual([2]);

    await probe(runId, "next-release?on=0");
    await evict(runId);
    expect(await state(runId)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    expect(await undecodableRow(runId)).toMatchObject({ kind: "start", version: "2" });
    const result = failedResultOf(runId, await storedFailureAt(runId), "lost");
    await expect.poll(async () => completions(await evidence(runId))).toEqual([result]);
  }, 15_000);
});

describe("Restarts on every execution through the host", () => {
  /** How a Run goes live on each execution, its opening asked for. */
  const liveOn = [
    [
      "Realtime",
      async (runId: string) => {
        const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
        openai.reply(openai.latest(), "<opening>");
        await openai.settle();
      },
    ],
    ["Gemini Live", (runId: string) => goLiveOverWsMedia(runId, "gemini-live")],
    ["Cascade", (runId: string) => goLiveOverWsMedia(runId, "cascade")],
  ] as const;

  it.each(liveOn)(
    "%s · a restart while live ends the Run as runtime_failed, never resuming it, and delivers its interrupted result to the Start's receiver (Invariant 4)",
    async (execution, live) => {
      const runId = `host-restarted-${execution.toLowerCase().replace(" ", "-")}`;
      await setClock(runId, now);
      await live(runId);

      await restartRuntime();
      await setClock(runId, now + 1_000);
      expect(await state(runId)).toMatchObject({
        phase: "ended",
        completion: { endReason: "runtime_failed" },
      });
      await expect
        .poll(async () => completions(await evidence(runId)))
        .toMatchObject([{ runId, outcome: "interrupted", reason: "runtime_failed" }]);
    },
    15_000,
  );

  it.each(liveOn)(
    "%s · a restart whose Start no longer decodes ends the live Run on the execution its envelope names, which tells its receiver that it was lost",
    async (execution, live) => {
      const runId = `host-lost-${execution.toLowerCase().replace(" ", "-")}`;
      await setClock(runId, now);
      await live(runId);
      await rewriteRows(runId, "run_start", () => "{");
      await evict(runId);

      expect(await state(runId)).toMatchObject({
        phase: "ended",
        completion: { endReason: "runtime_failed" },
      });
      // Only Realtime stores a call, so only there would its absence say the Run never went live.
      await expect
        .poll(async () => completions(await evidence(runId)))
        .toEqual([failedResultOf(runId, await storedFailureAt(runId), "lost")]);
    },
    15_000,
  );
});

describe("The media attachment's token through the host", () => {
  const wsMediaExecutions = [
    ["Gemini Live", "gemini-live"],
    ["Cascade", "cascade"],
  ] as const;

  it.each(wsMediaExecutions)(
    "%s · the Run accepts its media only with its own token, refuses a missing, wrong or other Run's token with 403, and stays free for the right page",
    async (_name, execution) => {
      const runId = `host-token-${execution}`;
      const otherId = `host-token-other-${execution}`;
      await setClock(runId, now);
      await setClock(otherId, now);
      const token = await startOverWsMedia(runId, execution);
      const otherToken = await startOverWsMedia(otherId, execution);

      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(otherToken).not.toBe(token);

      const refusals = [
        await attach(runId, null),
        await attach(runId, ["ws-media-v1"]),
        await attach(
          runId,
          attachmentProtocols(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`),
        ),
        await attach(runId, attachmentProtocols(otherToken)),
      ];

      expect(refusals.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
      expect(refusals.every(({ webSocket }) => webSocket === null)).toBe(true);

      const attached = await attach(runId, attachmentProtocols(token));

      expect(attached.status).toBe(101);
      expect(attached.headers.get("Sec-WebSocket-Protocol")).toBe("ws-media-v1");
      attached.webSocket?.accept();

      if (attached.webSocket !== null) openSockets.push(attached.webSocket);

      // The token is in no stored row and no diagnostic record of the Run.
      expect(JSON.stringify(await stateTables(runId))).not.toContain(token);
      expect(JSON.stringify(await diagnostics(runId))).not.toContain(token);
    },
    15_000,
  );

  it("the local Runtime's reads refuse a Host that is not loopback and any request with an Origin", async () => {
    const runId = "host-token-reads";
    await setClock(runId, now);
    await startOverWsMedia(runId, "gemini-live");

    const read = (url: string, origin?: string) =>
      platform.dispatchFetch(url, origin === undefined ? {} : { headers: { Origin: origin } });

    const foreignHost = controller(runId).replace("localhost", "runtime.test");

    expect([
      (await read(foreignHost)).status,
      (await read(`${foreignHost}/diagnostics`)).status,
      (await read(controller(runId), "http://localhost:8795")).status,
      (await read(controller(runId, "diagnostics"), "https://page.test")).status,
      (await read(controller(runId))).status,
    ]).toEqual([403, 403, 403, 403, 200]);
  });
});

describe("Realtime · presence through the host", () => {
  it("Realtime · a presence report renews the presence deadline; a malformed one is refused and renews nothing", async () => {
    const runId = "host-presence";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());

    const graceUntil = async () =>
      Schema.Struct({ presence: Schema.Struct({ graceUntil: Schema.Number }) }).pipe(read)(
        await (await platform.dispatchFetch(controller(runId))).json(),
      ).presence.graceUntil;

    expect(await graceUntil()).toBe(now + 15_000);

    await setClock(runId, now + 5_000);
    const malformed = await answer(runtime.reportPresence(runId, "yes"));
    expect(malformed).toEqual({
      refused: { status: 400, error: "invalid_runtime_presence_request" },
    });
    expect(await graceUntil()).toBe(now - 5_000 + 15_000);

    const renewed = await answer(runtime.reportPresence(runId, true));
    expect(renewed).toMatchObject({ value: { accepted: true } });
    expect(await graceUntil()).toBe(now + 15_000);
  });
});

describe("Realtime · a Stop's cause and the application's required stop through the host", () => {
  it("Realtime · /complete ends a live Run with the end reason it names, and one asking to end as the agent while live changes nothing", async () => {
    const runId = "host-stop-cause";
    await setClock(runId, now);
    const { openai, events } = await goLive(runId, providerLedSelection, withoutFarewellInput());

    const asAgent = await answer(runtime.stopRun(runId, { endReason: "agent_requested_end" }));
    expect(asAgent).toMatchObject({
      value: { accepted: false, conflict: false, state: { phase: "live" } },
    });
    const left = await answer(runtime.stopRun(runId, { endReason: "participant_disconnected" }));
    expect(left).toMatchObject({ value: { accepted: true } });
    await settleEnding(runId, openai);

    expect(await state(runId)).toMatchObject({
      completion: { endReason: "participant_disconnected", warnings: [] },
    });
    expect(
      runtimeEvents(readEvents(await events)).find(({ name }) => name === "runtime.ending"),
    ).toEqual({
      name: "runtime.ending",
      endReason: "participant_disconnected",
      source: "browser_request",
      strategy: "hard_stop",
    });
  });

  it("Realtime · the application's required stop ends an accepted Run as runtime_failed, hanging up its call", async () => {
    const runId = "host-required-stop";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());

    const stopped = await answer(runtime.stopFailedStart(runId));

    expect(stopped).toEqual({ value: { runId, accepted: true, acceptance: "accepted" } });
    await settleEnding(runId, openai);

    expect(await state(runId)).toMatchObject({
      completion: { outcome: "failed", endReason: "runtime_failed" },
    });
    expect((await evidence(runId)).hangups).toEqual(["rtc_host_required_stop"]);
    // The Run hangs its call up as its own.
    expect((await evidence(runId)).hangupRuns).toEqual([runId]);
  });

  it("Realtime · a required stop for a Run never accepted stores the fence, so a later Start for that run id is refused as not accepted", async () => {
    const runId = "host-fenced";
    await setClock(runId, now);

    const stopped = await answer(runtime.stopFailedStart(runId));

    expect(stopped).toEqual({ value: { runId, accepted: true, acceptance: "not_accepted" } });

    const refused = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(refused).toEqual({
      refused: {
        status: 409,
        runId,
        exchangeId: `exchange-${runId}`,
        acceptance: "not_accepted",
        error: "runtime_start_not_accepted",
      },
    });
    expect((await evidence(runId)).calls).toEqual([]);
    const resolved = await probe(runId, "acceptance");
    expect(await resolved.json()).toBe("not_accepted");
  });
});

describe("Realtime · a Start's acceptance, resolved through the host", () => {
  it("Realtime · resolving the acceptance of a Start Runtime accepted answers accepted and leaves its Run live", async () => {
    const runId = "host-acceptance-accepted";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());

    expect(await answer(runtime.resolveStartAcceptance(runId))).toEqual({ value: "accepted" });
    expect(await state(runId)).toMatchObject({ phase: "live" });

    await answer(runtime.stopRun(runId, { endReason: "participant_disconnected" }));
    await settleEnding(runId, openai);
  });

  it("Realtime · resolving the acceptance of a run id with no Start answers not_accepted and stores the fence, so a later Start for it is refused as not accepted", async () => {
    const runId = "host-acceptance-fenced";
    await setClock(runId, now);

    expect(await answer(runtime.resolveStartAcceptance(runId))).toEqual({
      value: "not_accepted",
    });
    expect(
      await answer(
        runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
      ),
    ).toEqual({
      refused: {
        status: 409,
        runId,
        exchangeId: `exchange-${runId}`,
        acceptance: "not_accepted",
        error: "runtime_start_not_accepted",
      },
    });
    expect((await evidence(runId)).calls).toEqual([]);
  });
});

describe("Realtime · Start refusals through the host", () => {
  it("a Start selecting a conversation or an execution Runtime does not list, or a profile no execution accepts, is refused, and nothing is created", async () => {
    const refusals = [
      {
        runId: "host-e7-conversation",
        body: (runId: string) =>
          startBody(
            runId,
            { ...providerLedSelection, conversation: { id: "unlisted", version: 1 } },
            withoutFarewellInput(),
          ),
        error: "conversation_selection_unavailable",
      },
      {
        runId: "host-e7-execution",
        body: (runId: string) =>
          startBody(
            runId,
            { ...providerLedSelection, execution: { id: "unlisted", version: 1 } },
            withoutFarewellInput(),
          ),
        error: "conversation_selection_unavailable",
      },
      {
        runId: "host-e7-profile",
        body: (runId: string) => ({
          ...startBody(runId, providerLedSelection, withoutFarewellInput()),
          profile: "unlisted-v1",
          connection: { exchangeId: `exchange-${runId}`, input: {} },
        }),
        error: "connection_profile_unavailable",
      },
      // The Start runs on the execution its selection names, which refuses another's profile.
      {
        runId: "host-e7-other-profile",
        body: (runId: string) => ({
          ...startBody(runId, providerLedSelection, withoutFarewellInput()),
          profile: "ws-media-v1",
          connection: { exchangeId: `exchange-${runId}` },
        }),
        error: "connection_profile_unavailable",
      },
    ];

    for (const { runId, body, error } of refusals) {
      await setClock(runId, now);
      const refused = await answer(runtime.startRun(body(runId)));

      expect(refused).toEqual({
        refused: {
          status: 409,
          runId,
          exchangeId: `exchange-${runId}`,
          acceptance: "not_accepted",
          error,
        },
      });
      expect((await evidence(runId)).calls).toEqual([]);
      expect((await platform.dispatchFetch(controller(runId))).status).toBe(404);
    }
  });

  it("Realtime · an input the design's contract refuses is refused at Start with invalid_conversation_input", async () => {
    const runId = "host-input";
    await setClock(runId, now);

    const refused = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, { contract: "unlisted-input/v1" })),
    );

    expect(refused).toMatchObject({
      refused: { status: 400, acceptance: "not_accepted", error: "invalid_conversation_input" },
    });
  });
});

/**
 * Every failure `/connection` answers is recorded as `runtime.start_failed`, with its
 * code, status, refusal or defect, acceptance and the first startup stage not reached (#1243).
 * The object's log keeps it even when the Start created no Run.
 */
describe("Realtime · a failed Start's record through the host", () => {
  const startFailures = async (runId: string) =>
    (await diagnosticRecords(runId))
      .filter(({ type }) => type === "runtime.start_failed")
      .map(({ payloadJson }) => Schema.Unknown.pipe(read)(JSON.parse(payloadJson)));

  it("Realtime · a Start whose authorization the application never answered is refused as unavailable, not accepted, and its record names why in Runtime's code, though no Run was created", async () => {
    const runId = "host-authorization-unanswered";
    await setClock(runId, now);
    const context = labContext(runId);

    const refused = await answer(
      runtime.startRun({
        ...startBody(runId, providerLedSelection, withoutFarewellInput()),
        diagnosticsContext: context,
      }),
    );

    expect(refused).toEqual({
      refused: {
        status: 503,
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
        // Why, in Runtime's code: the platform's words are never kept.
        message: "application_unanswered",
      },
    ]);
  });

  it("Realtime · a Start whose authorization answer breaks its contract gets the defect answer, and its record names the defect and none of its words, though no Run was created", async () => {
    const runId = "host-authorization-broken";
    await setClock(runId, now);

    const failed = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(failed).toEqual({
      refused: { status: 500, error: "runtime_controller_failed" },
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
      },
    ]);
  });

  it("Realtime · a Start refused before any Run records the refusal it answered", async () => {
    const runId = "host-authorization-refused";
    await setClock(runId, now);

    const refused = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(refused).toEqual({
      refused: {
        status: 403,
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

  it("Realtime · an accepted Run whose call OpenAI refuses records the failure as accepted, at the stage it did not reach", async () => {
    const runId = "host-refused-call-record";
    await setClock(runId, now);

    const refused = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(refused).toEqual({
      refused: {
        status: 502,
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
    await (await probe(runId, "row?table=run_lifecycle")).json(),
  );

  return storedLifecycleSchema.pipe(read)(JSON.parse(row?.row ?? "null")).value;
}

/** The callbacks the receiver got after the result froze: the delivery attempts. */
async function attemptsAfterFreeze(runId: string) {
  const frozenAt = (await storedLifecycle(runId)).delivery?.frozenAt ?? Infinity;

  return (await evidence(runId)).deliveries.filter(({ at }) => at >= frozenAt);
}

type Delivered = (typeof evidenceSchema)["Type"]["deliveries"][number];

/** The live events the stream declares, which the compiler holds to Runtime's list. */
const declaredLiveEvents = {
  "session.provider_event": true,
  "session.connected": true,
  "session.control_sent": true,
  "session.failed": true,
  "session.closed": true,
  "runtime.conversation_state": true,
  "runtime.ending": true,
  "runtime.controller_completed": true,
} satisfies Record<LiveEventName, true>;

/** A decode in the delivered format, which refuses a field it does not name. */
const strictly = <S extends Schema.Decoder<unknown>>(schema: S) =>
  Schema.decodeUnknownSync(schema, { onExcessProperty: "error" });

/**
 * A delivered result without its usage. The whole result, its usage included, is checked against
 * the result format first.
 */
function withoutUsage(body: Delivered["body"]) {
  expect(() => strictly(runtimeTerminalResultSchema)(body)).not.toThrow();
  const { runtimeUsage: _usage, ...rest } = body;

  return rest;
}

const isCompletion = (callback: string) => callback === "completeRun";

describe("Realtime · the frozen result delivered through the host", () => {
  it("Realtime · once the Run ends its transcript goes out, then its terminal result, with text as OpenAI gave it and no turn for blank text, each turn with its step, ids and flags and the agent's with OpenAI's output tokens, and the result with the Runtime's version; the status is stored with the Run", async () => {
    const runId = "host-delivery";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    const liveAt = now;
    openai.reply(openai.latest(), " <opening> ");
    openai.turn("item-1", "  <an answer>\n");
    openai.turn("item-2", "   ");
    await openai.settle();
    await setClock(runId, now + 1_000);
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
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
          step: "conversation",
          outputId: "reply-1",
          replyId: "resp-1",
          cut: false,
          outputTokens: 10,
        },
        {
          role: "participant",
          text: "  <an answer>\n",
          step: "conversation",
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
          // An item whose transcription came back with no words is failed.
          transcriptCompleteness: "incomplete",
          transcriptIncompleteReasons: [
            { kind: "eligible_transcript_item_failed", itemId: "item-2", role: "participant" },
          ],
          // The version the platform names the Worker that accepted the Run.
          runtimeVersion: "runtime-version-test",
        },
      },
    ]);
    expect(strictly(runtimeTerminalResultSchema)(delivered[1]?.body)).toMatchObject({
      outcome: "completed",
    });
    expect((await storedLifecycle(runId)).delivery).toMatchObject({
      status: "delivered",
      attempts: 1,
    });

    // Each change of the transcript went out live before, as a revision of its own.
    const live = (await evidence(runId)).deliveries
      .filter(({ at }) => at < liveAt + 1_000)
      .map(({ body }) =>
        Schema.Struct({ snapshot: Schema.Struct({ revision: Schema.Number }) }).pipe(read)(body),
      );

    expect(live.map(({ snapshot: { revision } }) => revision)).toEqual([1, 2]);
  });

  it("Realtime · an alarm whose delivery attempt fails returns; the next attempt goes at the retry's time, and a second alarm at once, as the platform's retry, sends nothing", async () => {
    const runId = "host-delivery-alarm";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    await probe(runId, "receiver?answers=unreachable");
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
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

  it("Realtime · a permanent refusal stops delivery at once, as blocked", async () => {
    const runId = "host-delivery-refused";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    await probe(runId, "receiver?answers=refuses");
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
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

  it("Realtime · a Run that never went live delivers a failed-start result, with no transcript", async () => {
    const runId = "host-delivery-failed-start";
    await setClock(runId, now);

    const started = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(started).toMatchObject({ value: { acceptance: "accepted" } });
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

describe("Realtime · Stop's answers and the ending's sources through the host", () => {
  it("Realtime · /complete before the Run is live changes nothing, and the Run goes live once browser audio is ready", async () => {
    const runId = "host-stop-setup";
    await setClock(runId, now);
    await answer(runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())));
    await OpenAi.connect(runId);
    await expect.poll(async () => (await state(runId)).phase).toBe("starting");

    const stopped = await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    expect(stopped).toMatchObject({
      value: { accepted: false, ending: false, idempotent: false, conflict: false },
    });
    expect((await state(runId)).phase).toBe("starting");
    await answer(runtime.reportMediaReady(runId));
    await expect.poll(async () => (await state(runId)).phase).toBe("live");
  });

  it.each([
    {
      name: "a /complete naming its source",
      end: (runId: string) =>
        answer(
          runtime.stopRun(runId, {
            endReason: "participant_stopped",
            source: "browser_close",
          }),
        ),
      source: "browser_close",
    },
    {
      name: "the application's required stop",
      end: (runId: string) => answer(runtime.stopFailedStart(runId)),
      source: "application_startup_failed",
    },
    {
      // Without a farewell the closing has none: the opening, in flight, plays out, then the margin.
      name: "the time limit",
      end: async (runId: string, openai: OpenAi) => {
        await advance(runId, 10_000);
        openai.reply(openai.latest(), "<question>");
        await openai.settle();
        await advance(runId, 2_000);
      },
      source: "timebox_alarm",
    },
  ])("Realtime · runtime.ending names the source of $name", async ({ end, source }) => {
    const runId = `host-source-${source}`;
    await setClock(runId, now);
    const { openai, events } = await goLive(
      runId,
      providerLedSelection,
      withoutFarewellInput(10_000),
    );
    await end(runId, openai);
    await settleEnding(runId, openai);
    expect(
      runtimeEvents(readEvents(await events)).find(({ name }) => name === "runtime.ending"),
    ).toMatchObject({ source });
  });

  it("Realtime · runtime.ending names the session's loss as its source", async () => {
    const runId = "host-source-lost";
    await setClock(runId, now);
    const { openai, events } = await goLive(runId, providerLedSelection, withoutFarewellInput());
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

describe("Realtime · diagnostics under their declared names", () => {
  it("Realtime · /diagnostics answers the records of a Run with a farewell: its startup, transitions, tool calls, provider events and closing assessment, each as its declaration reads it", async () => {
    const runId = "host-diagnostics";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, sampleFarewellInput());
    const reply = openai.latest();
    openai.speak(reply, "<question asked>");
    const unknown = openai.call(reply, "next_question");
    const finished = openai.call(reply, "finish");
    openai.finish(reply, "<question asked>");
    // The closing sentence follows once the question has played.
    openai.send({ type: "output_audio_buffer.stopped", response_id: reply });
    await openai.settle();
    openai.reply(openai.latest(), sampleFarewell);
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
        providerLedDiagnostics["conversation.transition"].pipe(read)(payload),
      ),
    ).toEqual([
      { from: { phase: "live", step: "conversation" }, to: { phase: "closing", farewell: true } },
      { from: { phase: "closing", farewell: true }, to: { phase: "ending" } },
    ]);
    expect(
      payloads("runtime.tool_call_handled").map(({ payload }) =>
        hostDiagnostics["runtime.tool_call_handled"].pipe(read)(payload),
      ),
    ).toEqual([
      // A tool the Run's design never declared is named so, whatever the model called it.
      expect.objectContaining({
        toolName: "undeclared",
        toolCallId: unknown,
        responseId: reply,
        argumentsBytes: 2,
        state: { phase: "live", step: "conversation" },
        outcome: "ignored",
      }),
      expect.objectContaining({
        toolName: "finish",
        toolCallId: finished,
        responseId: reply,
        state: { phase: "live", step: "conversation" },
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
        providerLedDiagnostics["conversation.closing_assessment"].pipe(read)(payload),
      ),
    ).toEqual([
      {
        warnings: [],
        finalizedAt: (await storedLifecycle(runId)).delivery?.frozenAt,
        endReason: "agent_requested_end",
      },
    ]);
  });

  it("Realtime · the event stream carries only the live stream's declared events through a farewell Run's tool calls, closing and ending, and none of its records", async () => {
    const runId = "host-declared-stream";
    await setClock(runId, now);
    const { openai, events } = await goLive(runId, providerLedSelection, sampleFarewellInput());
    const reply = openai.latest();
    openai.speak(reply, "<question asked>");
    openai.call(reply, "next_question");
    openai.call(reply, "finish");
    openai.finish(reply, "<question asked>");
    openai.send({ type: "output_audio_buffer.stopped", response_id: reply });
    await openai.settle();
    openai.reply(openai.latest(), sampleFarewell);
    await openai.settle();
    await advance(runId, 2_000);
    await settleEnding(runId, openai);

    const stream = readEvents(await events);
    const names = stream.map(({ name }) => name);
    const declared: readonly string[] = Object.keys(declaredLiveEvents);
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
    expect(
      runtimeEvents(stream).filter(({ name }) => name === "runtime.conversation_state"),
    ).toEqual([
      { name: "runtime.conversation_state", phase: "live", step: "conversation" },
      { name: "runtime.conversation_state", phase: "closing", farewell: true },
    ]);
    // The farewell played to its end, so the Run ends as the agent's graceful completion.
    expect(runtimeEvents(stream).find(({ name }) => name === "runtime.ending")).toEqual({
      name: "runtime.ending",
      endReason: "agent_requested_end",
      source: "agent_completion",
      strategy: "graceful_agent_completion",
    });
    // The Run recorded its diagnostics all the same; none of their kinds is a stream event.
    const kinds = new Set((await diagnosticRecords(runId)).map(({ type }) => type));
    expect(kinds.size).toBeGreaterThan(0);
    expect(names.filter((name) => kinds.has(name))).toEqual([]);
  });

  it("Invariant 8 · Realtime · speech leaked over the agent's reply while interruption is not allowed is recorded once as ignored, by the pass of its turn's end, naming its commit and step; its words and a turn that counted record none", async () => {
    const runId = "host-speech-ignored";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    openai.reply(openai.latest(), "<question>");
    openai.turn("item-1", "<answer>");
    // OpenAI's turn detection starts the reply on its own (automatic replies), which speaks.
    openai.send({ type: "response.created", response: { id: "auto-1", metadata: null } });
    openai.speak("auto-1", "<reply so far>");
    await openai.settle();
    openai.turn("item-2", "<leaked words>");
    await openai.settle();

    const records = await diagnosticRecords(runId);

    /** The event of the last pass recorded before a record: the pass that recorded it. */
    const passOf = (index: number) =>
      records
        .slice(0, index)
        .flatMap(({ type, payloadJson }) =>
          type === "run.pass" ? [passSchema.pipe(read)(JSON.parse(payloadJson)).event] : [],
        )
        .at(-1);

    expect(
      records.flatMap(({ type, payloadJson }, index) =>
        type === "run.participant_speech_ignored"
          ? [
              {
                pass: passOf(index),
                payload: hostDiagnostics["run.participant_speech_ignored"].pipe(read)(
                  JSON.parse(payloadJson),
                ),
              },
            ]
          : [],
      ),
    ).toEqual([
      {
        pass: "participant_turn_ended",
        payload: { commitId: "item-2", step: "conversation" },
      },
    ]);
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

/** The diagnostics context and the failure records (#1156). */
describe("Realtime · the diagnostics context and failure records through the host", () => {
  /**
   * An OpenAI error while the Run is live is recorded as the Run's degradation, once per Run,
   * before the error's own record, and the Run stays live: `{ source: "provider", errorText,
   * code, degradationKind: "provider_error", sessionId }`, after the context. Its text is
   * OpenAI's code, never OpenAI's message (#172).
   */
  it("Realtime · an OpenAI error while live records provider_error once, named by OpenAI's code, before the error's own record, and the Run stays live", async () => {
    const runId = "host-provider-error";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput(), {
      surface: "lab",
    });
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
        errorText: "invalid_value",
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
   * Once the side connection opens, before the browser's audio is ready (#1160), an OpenAI
   * error and an error event on the side connection record `provider_error` and
   * `sideband_websocket`. An error with
   * neither type nor code reads `"openai_error"`, with no code.
   * Each kind is recorded once per Run, so the same failures once live record nothing more.
   */
  it("Realtime · an OpenAI error and a side connection error after the execution connected, before browser audio, record provider_error and sideband_websocket, and neither again once live", async () => {
    const early = "host-provider-error-early";
    await setClock(early, now);

    const started = await answer(
      runtime.startRun({
        ...startBody(early, providerLedSelection, withoutFarewellInput()),
        diagnosticsContext: { surface: "lab" },
      }),
    );

    expect(started).toMatchObject({ value: { acceptance: "accepted" } });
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
        errorText: "openai_error",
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

    await answer(runtime.reportMediaReady(early));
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
   * OpenAI's answers to Ending's steps (`input_audio_buffer_commit_empty`,
   * `response_cancel_not_active`) record no degradation. An error in a closing, a farewell's
   * included, and in Ending is recorded.
   */
  it("Realtime · OpenAI's answers to Ending's steps record none; an error in a farewell closing or in Ending records provider_error", async () => {
    const closing = "host-provider-error-closing";
    await setClock(closing, now);

    const farewell = await goLive(closing, providerLedSelection, sampleFarewellInput(), {
      surface: "lab",
    });

    farewell.openai.send(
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
    farewell.openai.reply(farewell.openai.latest(), "<question>");
    farewell.openai.turn("item-1", "<answer>");
    await farewell.openai.settle();
    const answered = farewell.openai.latest();
    farewell.openai.call(answered, "finish");
    farewell.openai.finish(answered, "");
    await farewell.openai.settle();
    expect(await storedLifecycle(closing)).toMatchObject({ phase: "closing" });
    farewell.openai.send({
      type: "error",
      error: { message: "In closing.", code: "closing_code" },
    });
    await expect
      .poll(async () => degradationsOf(closing))
      .toEqual([
        {
          source: "provider",
          errorText: "closing_code",
          code: "closing_code",
          degradationKind: "provider_error",
          sessionId: "rtc_host_provider_error_closing",
        },
      ]);

    const ending = "host-provider-error-ending";
    await setClock(ending, now);
    const plain = await goLive(ending, providerLedSelection, withoutFarewellInput(), {
      surface: "lab",
    });
    plain.openai.speak(plain.openai.latest(), "<question being asked>");
    await answer(runtime.stopRun(ending, { endReason: "participant_stopped" }));
    expect(await storedLifecycle(ending)).toMatchObject({ phase: "ending" });
    plain.openai.send({ type: "error", error: { message: "In ending.", code: "ending_code" } });
    await settleEnding(ending, plain.openai);
    expect(await degradationsOf(ending)).toEqual([
      {
        source: "provider",
        errorText: "ending_code",
        code: "ending_code",
        degradationKind: "provider_error",
        sessionId: "rtc_host_provider_error_ending",
      },
    ]);
  });

  /**
   * An error event on the side connection that no close follows (#1158) records `{ source: "realtime_execution", errorText: "OpenAI sideband WebSocket closed
   * unexpectedly.", degradationKind: "sideband_websocket", sessionId }`, after the context, once
   * per Run; the Run stays live and goes on reading the connection. Its close still ends the Run
   * as `runtime_failed` (PR #1093's decision).
   */
  it("Realtime · an error event on the side connection without its close records sideband_websocket once; the Run stays live and reads what the connection carries after it, and the close that follows ends it as runtime_failed", async () => {
    const runId = "host-side-error";
    await setClock(runId, now);
    const context = labContext(runId);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput(), context);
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
   * The same is recorded in a finishing without farewell and in Ending, while the side
   * connection still admits messages, and the Run goes on in each.
   */
  it("Realtime · an error event on the side connection in a finishing without farewell or in Ending records sideband_websocket, and the closing or Ending goes on", async () => {
    const closing = "host-side-error-closing";
    await setClock(closing, now);
    const finishing = await goLive(closing, providerLedSelection, withoutFarewellInput(), {
      surface: "lab",
    });
    const reply = finishing.openai.latest();
    finishing.openai.speak(reply, "<thanks>");
    finishing.openai.call(reply, "finish");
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
    const plain = await goLive(ending, providerLedSelection, withoutFarewellInput(), {
      surface: "lab",
    });
    plain.openai.speak(plain.openai.latest(), "<question being asked>");
    await answer(runtime.stopRun(ending, { endReason: "participant_stopped" }));
    expect(await storedLifecycle(ending)).toMatchObject({ phase: "ending" });
    await probe(ending, "side-error");
    await settleEnding(ending, plain.openai);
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
   * Every payload is kept as the sanitizer leaves it (#1158): the context's strings and OpenAI's have their whitespace collapsed, and are
   * cut at 500 characters; a payload whose JSON still exceeds 4,000 bytes is replaced by its
   * omission. OpenAI's error is kept by its codes, never its message (#172).
   */
  it("Realtime · every record's payload is sanitized, the Start's context kept once in the opening record, and one still past 4,000 bytes is omitted", async () => {
    const runId = "host-sanitized";
    await setClock(runId, now);

    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput(), {
      surface: "lab   surface\twith\nspace",
      environment: "env  task-based,\tweek_1",
      appResourceKind: "lab_run",
      appResourceId: "x".repeat(700),
    });

    openai.send({
      type: "error",
      event_id: "  ev   one  ",
      error: {
        type: "invalid_request_error",
        code: "bad_param",
        message: `A  message\nwith ${fakeKey("sk-")} secret in week_1`,
        param: `p${"a".repeat(600)}`,
        event_id: "  client   ev  ",
      },
    });
    await openai.takenIn();
    expect(await degradationsOf(runId)).toHaveLength(1);

    const kept = {
      surface: "lab surface with space",
      environment: "env task-based, week_1",
      appResourceKind: "lab_run",
      appResourceId: `${"x".repeat(497)}...`,
    };

    const records = await diagnosticRecords(runId);

    const opening = records
      .filter(({ type }) => type === "run.started")
      .map(({ payloadJson }) => hostDiagnostics["run.started"].pipe(read)(JSON.parse(payloadJson)));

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
        param: `p${"a".repeat(496)}...`,
        eventId: "client ev",
      },
    });
    expect(await degradationsOf(runId)).toEqual([
      {
        source: "provider",
        errorText: "bad_param",
        code: "bad_param",
        degradationKind: "provider_error",
        sessionId: "rtc_host_sanitized",
      },
    ]);
    // No record keeps any of the message's words.
    expect(records.filter(({ payloadJson }) => payloadJson.includes("secret"))).toEqual([]);
    expect(records.filter(({ payloadJson }) => payloadJson.includes(fakeKey("sk-")))).toEqual([]);

    const big = "host-sanitized-size";
    await setClock(big, now);

    const sized = await goLive(big, providerLedSelection, withoutFarewellInput(), {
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
    const started = (await diagnosticRecords(big)).find(({ type }) => type === "run.started");
    expect(
      hostDiagnostics["run.started"].pipe(read)(JSON.parse(started?.payloadJson ?? "null"))
        .application,
    ).toEqual({
      surface: `${"s".repeat(497)}...`,
      environment: `${"e".repeat(497)}...`,
      appResourceKind: `${"k".repeat(497)}...`,
      appResourceId: `${"i".repeat(497)}...`,
    });
  });

  /**
   * OpenAI's error reaches the browser by its type, code, param and event id, never its message,
   * whose free text may hold anything, a key included (#172). Every other field streams as it
   * was given: what was said, ids and the source a Stop named, words such as `task-based`,
   * `risk-free` or `week_1` included. The provider's event types and reply ids, which the pages
   * read for playback, are kept.
   */
  it("Realtime · OpenAI's error streams by its codes alone, and what was said and every other field streams unchanged", async () => {
    const runId = "host-browser-stream";
    await setClock(runId, now);

    const { openai, events } = await goLive(runId, providerLedSelection, withoutFarewellInput(), {
      surface: "lab task-based",
    });

    const agentWords = "Is it task-based, risk-free? Say sk-learn.";
    const participantWords = "In week_1 it was task-based, and risk-free.";

    const reply = openai.latest();
    openai.speak(reply, agentWords);
    openai.send(
      {
        type: "response.output_audio_transcript.done",
        response_id: reply,
        item_id: "item_week_1",
        transcript: agentWords,
      },
      { type: "response.done", response: { id: reply, status: "completed", usage: usage() } },
      { type: "output_audio_buffer.stopped", response_id: reply },
    );
    openai.turn("item-2", participantWords);
    openai.send({
      type: "error",
      event_id: "event_week_1",
      error: {
        type: "invalid_request_error",
        message: `Bad ${fakeKey("sk-error")}, ${fakeKey("csk-error")} in a provider-side thing`,
        code: "invalid_value",
        param: "session.risk-free",
        event_id: "client_task-based",
      },
    });
    await openai.settle();
    expect(await degradationsOf(runId)).toHaveLength(1);
    await answer(
      runtime.stopRun(runId, {
        endReason: "participant_stopped",
        source: "browser task-based",
      }),
    );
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
      sessionId: "rtc_host_browser_stream",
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
        item_id: "item_week_1",
        response_id: reply,
        transcript: agentWords,
      },
      {
        ...envelope,
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item-2",
        transcript: participantWords,
      },
      {
        ...envelope,
        type: "error",
        event_id: "event_week_1",
      },
    ]);

    const streamedError = before.find(
      ({ name, payload }) => name === "session.provider_event" && payload.type === "error",
    )?.payload;

    expect(streamedError?.error).toEqual({
      type: "invalid_request_error",
      code: "invalid_value",
      param: "session.risk-free",
      event_id: "client_task-based",
    });
    expect(streamed.find(({ name }) => name === "runtime.ending")?.payload).toMatchObject({
      endReason: "participant_stopped",
      source: "browser task-based",
    });
    // None of the error's message reaches the browser.
    expect(
      ["sk-error", "csk-error", "provider-side"].filter((word) => text.includes(word)),
    ).toEqual([]);
  });

  /**
   * An opening reply that the side connection cannot carry fails the session: the Run
   * ends as `runtime_failed` and records `{ source: "runtime_controller", errorText:
   * "provider_command:provider_command_send_failed", degradationKind: "session_failed",
   * sessionId }`. A later command it cannot carry, such as the closing's session update, fails
   * the Run and records none.
   */
  it("Realtime · an opening the side connection cannot carry fails the Run and records the session's failure; the closing's session update it cannot carry records none", async () => {
    const opening = "host-unsendable-opening";
    await setClock(opening, now);

    const started = await answer(
      runtime.startRun({
        ...startBody(opening, providerLedSelection, withoutFarewellInput()),
        diagnosticsContext: { surface: "lab" },
      }),
    );

    expect(started).toMatchObject({ value: { acceptance: "accepted" } });
    const refused = await OpenAi.connect(opening);
    await expect.poll(async () => (await state(opening)).phase).toBe("starting");
    await answer(runtime.reportMediaReady(opening));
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

    const closing = "host-unsendable-update";
    await setClock(closing, now);
    const { openai } = await goLive(closing, providerLedSelection, sampleFarewellInput());
    const reply = openai.latest();
    openai.speak(reply, "<question asked>");
    openai.call(reply, "finish");
    openai.finish(reply, "<question asked>");
    await settleEnding(closing, openai);
    // The closing fails without its farewell; its end reason stands.
    expect(await state(closing)).toMatchObject({
      completion: { endReason: "agent_requested_end", warnings: ["closing_response_failed"] },
    });
    expect(await degradationsOf(closing)).toEqual([]);
  });
});

/**
 * `session.failed`, which a page reads to report a lost connection (#1170). Its envelope is every
 * browser event's; its data:
 *
 * - an opening reply the side connection cannot carry, once live: the failure's text, before the
 *   Run's `runtime.ending`; the opening's dispatch (`session.control_sent`) is never told;
 * - a side connection that cannot be opened while starting, told twice: the kit's failure, with
 *   how long it tried (from its request) and what the connection carried (nothing), then the
 *   setup failure, with the failure's text alone;
 * - a call OpenAI refuses at Start: the failure's text, with no session, as no call exists.
 *
 * A side connection lost while live, and a Run that never gets the browser's audio before its
 * starting deadline, tell none.
 */
describe("Realtime · session.failed through the host", () => {
  it("Realtime · an opening the side connection cannot carry tells the browser session.failed with the failure's text before the Run's ending, and no dispatch", async () => {
    const runId = "host-told-unsendable-opening";
    await setClock(runId, now);

    const started = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(started).toMatchObject({ value: { acceptance: "accepted" } });
    const openai = await OpenAi.connect(runId);
    const events = openEvents(runId);
    await expect.poll(async () => (await state(runId)).phase).toBe("starting");
    await answer(runtime.reportMediaReady(runId));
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

  it("Realtime · a side connection that cannot be opened while starting tells the browser session.failed twice, for the connection's failure and for the setup's", async () => {
    const runId = "host-refused-side";
    await setClock(runId, now);

    const started = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(started).toMatchObject({ value: { acceptance: "accepted" } });

    const failures = readEvents(await openEvents(runId)).filter(
      ({ name }) => name === "session.failed",
    );

    const told = {
      event: "session.failed",
      observedAt: new Date(now + 4).toISOString(),
      runId,
      sessionId: "rtc_host_refused_side",
    };

    const message = "session_setup:sideband_connect_failed status=503";
    expect(failures.map(({ payload }) => payload)).toEqual([
      { ...told, elapsedMs: 4, message, eventCount: 0, eventTypeCounts: {} },
      { ...told, message },
    ]);
  });

  it("Realtime · a call OpenAI refuses at Start tells the browser session.failed with the failure's text and no session", async () => {
    const runId = "host-refused-call";
    await setClock(runId, now);

    const started = await answer(
      runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
    );

    expect(started).toMatchObject({
      refused: { status: 502, acceptance: "accepted", error: "provider_call_failed" },
    });

    const failures = readEvents(await openEvents(runId)).filter(
      ({ name }) => name === "session.failed",
    );

    expect(failures.map(({ payload }) => payload)).toEqual([
      {
        event: "session.failed",
        observedAt: new Date(now).toISOString(),
        runId,
        message: "call_creation:provider_call_http_500 status=500 requestId=req_refused",
      },
    ]);
  });

  it("Realtime · a side connection lost while live, and a Run whose starting deadline passes before browser audio, tell no session.failed", async () => {
    const lost = "host-told-lost";
    await setClock(lost, now);
    const { openai, events } = await goLive(lost, providerLedSelection, withoutFarewellInput());
    openai.reply(openai.latest(), "<opening>");
    await openai.settle();
    openai.close();
    await expect.poll(async () => (await state(lost)).phase).toBe("ended");
    const lostStream = readEvents(await events);

    const expired = "host-told-expired";
    await setClock(expired, now);
    await answer(
      runtime.startRun(startBody(expired, providerLedSelection, withoutFarewellInput())),
    );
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
  const tables = ["run_start", "run_lifecycle", "run_record", "run_call"];

  return Promise.all(
    tables.map(async (table) => ({
      table,
      rows: Schema.Unknown.pipe(read)(await (await probe(runId, `row?table=${table}`)).json()),
    })),
  );
}

/** How long the Runtime keeps a settled object's storage by default: 7 days. */
const purgeTtlMs = 7 * 24 * 60 * 60 * 1_000;

/** The names of the tables the Run's object holds, SQLite's own included. */
async function tables(runId: string) {
  return Schema.Array(Schema.String).pipe(read)(await (await probe(runId, "tables")).json());
}

/** When the Run's terminal delivery settled, as its object marked it: one time, or none. */
async function settledAt(runId: string) {
  return Schema.Array(Schema.Number).pipe(read)(await (await probe(runId, "settled")).json());
}

/** What the Run's object holds: its tables and its alarm. */
async function held(runId: string) {
  return { tables: await tables(runId), alarmAt: (await evidence(runId)).alarmAt };
}

/** Moves the clock from another object, so that one that left memory next wakes at `at`. */
const setClockAsleep = (at: number) => setClock("purge-clock", at);

/** What an object that holds nothing has. */
const nothingHeld = { tables: [], alarmAt: null };

/** The HTTP status a read of the Run's state answers: 404 for no Run. */
const stateStatus = async (runId: string) =>
  (await platform.dispatchFetch(controller(runId))).status;

/** The log's own account in the Run's final summary, and the summary's place in the log. */
function loggedBySummary(rows: readonly LogRow[]) {
  const summary = rows.find(({ kind }) => kind === "run.summary");

  const { diagnosticLog } = hostDiagnostics["run.summary"].pipe(read)(
    JSON.parse(summary?.payload ?? "null"),
  );

  return { seq: summary?.seq ?? null, ...diagnosticLog };
}

/**
 * A Run that goes live, hears one answer and is stopped, then delivered to its receiver. With
 * `refuseAnswer`, the storage refuses the log's writes while the answer is heard.
 */
async function answeredAndStopped(runId: string, refuseAnswer = false) {
  await setClock(runId, now);
  const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
  openai.reply(openai.latest(), "<opening>");
  await openai.settle();

  if (refuseAnswer) await probe(runId, "log-refuse?on=1");
  openai.turn("item-1", "<an answer>");
  await openai.settle();

  if (refuseAnswer) await probe(runId, "log-refuse?on=0");
  await setClock(runId, now + 1_000);
  await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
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

describe("Realtime · each Run's diagnostic log through the host", () => {
  it("Realtime · once the Run ended and its object restarted, the log holds every record the Run recorded, in order, at its kind's version, and the summary counts those before it", async () => {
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
    // `run.started` is at version 4 since its limits name the Start's silence limit, `run.summary`
    // at version 3 since it counts its saves' rows, and `realtime.provider_event_observed` at
    // version 3 since an error's message left it.
    expect(new Set(rows.map(({ kind, version }) => expectedVersion(kind) === version))).toEqual(
      new Set([true]),
    );
    expect(rows[0]?.kind).toBe("run.started");
    const logged = loggedBySummary(rows);
    expect(logged).toMatchObject({ failedEmissions: 0, droppedRecords: 0 });
    expect(logged.emittedRecords).toBe((logged.seq ?? 0) - 1);
    // It restarts workerd and may wait out the log's real 2-second delay: a loaded runner needs
    // more than the default 5 seconds.
  }, 20_000);

  it("Realtime · a record that no state write carries reaches the log within 2 seconds, while the Run goes on", async () => {
    const runId = "log-waiting";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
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

  it("Realtime · a log write the storage refuses changes neither the Run's result nor its delivery, and the summary counts the records it lost", async () => {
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
    expect(logged.failedEmissions).toBeGreaterThan(0);
    expect(logged.emittedRecords).toBe((logged.seq ?? 0) - 1);
    // The refused records are missing from the log; the Run recorded them all.
    const recorded = await recordedRows(refusing);
    expect(logged.emittedRecords + logged.failedEmissions).toBe(
      recorded.findIndex(({ kind }) => kind === "run.summary"),
    );
    expect(rows.length).toBeLessThan(recorded.length);
  });

  it("Realtime · the local Runtime's /diagnostics route answers the Run's log page by page, in sequence, the rows a person reads, after its object left memory", async () => {
    const runId = "log-route";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    // Each of OpenAI's rate-limit events is one record: more than two pages of them.
    const filler = { type: "rate_limits.updated", rate_limits: [] };
    openai.send(...Array.from({ length: 2_100 }, () => filler));
    await openai.settle();
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");
    await evict(runId);

    // Reading wakes the object, whose restart the log keeps after the Run's summary, written
    // before the answer.
    const answered = await routeRows(runId);
    const kinds = answered.map(({ kind }) => kind);
    expect(answered.length).toBeGreaterThan(2_000);
    expect(answered.map(({ seq }) => seq)).toEqual(answered.map((_, index) => index + 1));
    expect(kinds).toContain("run.summary");
    expect(kinds.indexOf("run.restarted")).toBeGreaterThan(kinds.indexOf("run.summary"));
    expect(answered).toEqual(await logRows(runId));

    const unknown = await platform.dispatchFetch(`${controller(runId, "diagnostics")}?cursor=-1`);
    expect({ status: unknown.status, body: await unknown.json() }).toEqual({
      status: 400,
      body: { error: "invalid_diagnostic_cursor" },
    });
  }, 30_000);

  it("Realtime · past 10,000 records the log keeps 10,000 rows, the last the Run's summary with the records it dropped", async () => {
    const runId = "log-ceiling";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
    // Each of OpenAI's rate-limit events is one record, and nothing else.
    const filler = { type: "rate_limits.updated", rate_limits: [] };

    for (let sent = 0; sent < 11_000; sent += 500)
      openai.send(...Array.from({ length: 500 }, () => filler));
    await openai.settle();
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");

    const rows = (await logRows(runId)) ?? [];
    expect(rows.length).toBe(10_000);
    expect(rows.at(-1)?.kind).toBe("run.summary");
    const logged = loggedBySummary(rows);
    expect(logged).toMatchObject({ seq: 10_000, emittedRecords: 9_999, failedEmissions: 0 });
    expect(logged.droppedRecords).toBeGreaterThan(0);
  }, 60_000);
});

/**
 * Every kind a Runtime declares, the host's and each execution's: its version, where its records go,
 * and the stream production writes them to, which only a failed Start's tells from its payload.
 */
const declaredKinds = [
  ["run.started", 4, "operational", "log"],
  ["run.restarted", 2, "operational", "log"],
  ["run.stored_state_undecodable", 3, "operational", "error"],
  ["run.write_failed", 3, "operational", "error"],
  ["run.participant_speech_ignored", 2, "operational", "log"],
  ["run.pass", 2, "trace", "log"],
  ["run.summary", 3, "operational", "log"],
  ["runtime.startup", 2, "operational", "log"],
  ["runtime.start_failed", 3, "operational", "error"],
  ["runtime.live_degraded", 2, "operational", "error"],
  ["runtime.publication_blocked", 3, "operational", "error"],
  ["runtime.publication_expired", 3, "operational", "error"],
  ["runtime.tool_call_handled", 3, "operational", "log"],
  ["gate.test_options", 2, "trace", "log"],
  ["conversation.transition", 2, "operational", "log"],
  ["conversation.decision", 2, "operational", "log"],
  ["conversation.closing_assessment", 2, "operational", "log"],
  ["realtime.close_finished", 2, "operational", "log"],
  ["realtime.provider_event_observed", 3, "trace", "log"],
  ["gemini_live.session_opened", 2, "operational", "log"],
  ["gemini_live.session_lost", 2, "operational", "error"],
  ["gemini_live.provider_message", 3, "trace", "log"],
  ["gemini_live.turn_audio", 2, "trace", "log"],
  ["gemini_live.output_played", 2, "trace", "log"],
  ["cascade.session_opened", 3, "operational", "log"],
  ["cascade.provider_lost", 3, "operational", "error"],
  ["cascade.model_retry", 3, "operational", "log"],
  ["cascade.recognition_opened", 2, "trace", "log"],
  ["cascade.recognition_closed", 2, "trace", "log"],
  ["cascade.output_audio", 2, "trace", "log"],
  ["cascade.output_played", 2, "trace", "log"],
] as const;

const operationalKinds = declaredKinds.flatMap(([kind, version, visibility, stream]) =>
  visibility === "operational" ? [{ kind, version, stream }] : [],
);

const linesSchema = Schema.Array(
  Schema.Struct({
    stream: Schema.Literals(["log", "error"]),
    // Every field of the line, and no other.
    entry: Schema.Struct({
      service: Schema.String,
      runId: Schema.NullOr(Schema.String),
      at: Schema.Int,
      kind: Schema.String,
      version: Schema.Int,
      payload: Schema.Record(Schema.String, Schema.Json),
    }),
    /** The rows the storage counted for the store's statements when the line went out. */
    storeRows: Schema.Int,
  }),
);

/** The lines a Run hosted as production hosts it emitted, in order. */
async function telemetry(runId: string) {
  return strictly(linesSchema)(await (await probe(runId, "telemetry")).json());
}

/** What the `/diagnostics` route answers for a Run whose host keeps no log. */
async function diagnosticsAnswer(runId: string) {
  const answered = await platform.dispatchFetch(`${controller(runId, "diagnostics")}?cursor=0`);

  return { status: answered.status, body: await answered.json() };
}

const noDiagnostics = { status: 404, body: { error: "not_found" } };

const byKind = (left: Readonly<{ kind: string }>, right: Readonly<{ kind: string }>) =>
  left.kind.localeCompare(right.kind);

describe("The Run's telemetry, in production and locally, through the host", () => {
  it("each kind the host and the executions declare is kept by the local log, and only an operational one is a line of production's, on the stream its severity names", async () => {
    const local = "every-kind";
    const production = "every-kind-production-log";

    for (const runId of [local, production]) {
      await setClock(runId, now);
      expect(
        await answer(
          runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
        ),
      ).toMatchObject({ value: { acceptance: "accepted" } });
    }

    // The Run recorded each declared kind once, and a refused Start besides the defect.
    const marked = Schema.is(loose({ every: Schema.Literal("kind") }));

    const kept = (await routeRows(local)).filter(({ payload }) => marked(JSON.parse(payload)));

    expect(kept.map(({ kind, version }) => ({ kind, version })).toSorted(byKind)).toEqual(
      [
        ...declaredKinds.map(([kind, version]) => ({ kind, version })),
        { kind: "runtime.start_failed", version: 3 },
      ].toSorted(byKind),
    );
    expect(declaredKinds.length).toBe(31);

    const emitted = (await telemetry(production)).filter(({ entry }) => marked(entry.payload));

    expect(
      emitted
        .map(({ stream, entry: { kind, version } }) => ({ kind, version, stream }))
        .toSorted((left, right) => byKind(left, right) || left.stream.localeCompare(right.stream)),
    ).toEqual(
      [...operationalKinds, { kind: "runtime.start_failed", version: 3, stream: "log" }].toSorted(
        (left, right) => byKind(left, right) || left.stream.localeCompare(right.stream),
      ),
    );
    expect(operationalKinds.length).toBe(21);
  });

  it("Realtime · a Run production hosts emits what it did as lines naming it, with none of what was said or prompted, and keeps no diagnostic in its storage, whose rows its summary counts", async () => {
    const production = "telemetry-production-log";
    const twin = "telemetry-twin";
    const input = sampleFarewellInput();

    /**
     * The participant answers, OpenAI reports an error, and its own reply calls a tool of the model's
     * own words, which the Run's design never declared, then `finish`.
     */
    const converse = async (runId: string) => {
      await setClock(runId, now);
      const { openai } = await goLive(runId, providerLedSelection, input, labContext(runId));
      openai.reply(openai.latest(), "<question asked>");
      openai.turn("item-1", "<an answer>");
      openai.send(
        { type: "error", error: { code: "<openai's code>", message: "<what OpenAI said>" } },
        { type: "response.created", response: { id: "resp-own", metadata: null } },
      );
      openai.speak("resp-own", "<words of its own>");
      openai.call("resp-own", "<a tool the model named in its own words>");
      openai.call("resp-own", "finish");
      openai.finish("resp-own", "<words of its own>");
      openai.send({ type: "output_audio_buffer.stopped", response_id: "resp-own" });
      await openai.settle();
      openai.reply(openai.latest(), sampleFarewell);
      await openai.settle();
      await advance(runId, 2_000);
      await settleEnding(runId, openai);
      await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");
    };

    await converse(twin);
    await converse(production);
    const lines = await telemetry(production);

    // The operational records the same Run leaves in the local log, and no trace record.
    const kinds = (records: readonly Readonly<{ kind: string }>[]) =>
      new Set(records.map(({ kind }) => kind));

    const operational = kinds(operationalKinds);

    expect(kinds(lines.map(({ entry }) => entry))).toEqual(
      kinds((await recordedRows(twin)).filter(({ kind }) => operational.has(kind))),
    );
    expect(kinds(await recordedRows(twin)).has("run.pass")).toBe(true);

    // Each line names its Run, its kind at its version, and goes to the stream of its severity.
    expect(
      lines.filter(
        ({ stream, entry }) =>
          entry.service !== "voiceflare-runtime" ||
          entry.runId !== production ||
          !operationalKinds.some(
            (declared) =>
              declared.kind === entry.kind &&
              declared.version === entry.version &&
              declared.stream === stream,
          ),
      ),
    ).toEqual([]);
    expect(
      lines.filter(({ stream }) => stream === "error").map(({ entry }) => entry),
    ).toMatchObject([
      // OpenAI's code had no code's shape: none of its text is kept.
      {
        kind: "runtime.live_degraded",
        payload: { errorText: "unrecognized", code: "unrecognized" },
      },
    ]);
    expect(
      lines.flatMap(({ entry }) =>
        entry.kind === "runtime.tool_call_handled" ? [entry.payload.toolName] : [],
      ),
    ).toEqual(["undeclared", "finish"]);

    // Nothing that was said, prompted or answered by OpenAI in free text is in any line, though the
    // Run held all of it: its receiver got the transcript.
    const texts = [
      "<question asked>",
      "<an answer>",
      "<words of its own>",
      sampleFarewell,
      "<what OpenAI said>",
      "<openai's code>",
      "<a tool the model named in its own words>",
      ...input.instructions.split("\n"),
      ...input.finishToolDescription.split("\n").filter((line) => line !== ""),
    ];
    const written = JSON.stringify(lines);
    expect(texts.filter((text) => written.includes(text))).toEqual([]);
    expect(JSON.stringify((await evidence(production)).deliveries)).toContain("<an answer>");

    // The summary counts the lines before it, none dropped though the Run recorded passes too, and
    // the rows the storage counted for the store.
    const at = lines.findIndex(({ entry }) => entry.kind === "run.summary");
    const summary = strictly(hostDiagnostics["run.summary"])(lines[at]?.entry.payload);

    expect(summary.diagnosticLog).toEqual({
      emittedRecords: at,
      failedEmissions: 0,
      droppedRecords: 0,
    });
    expect(summary.sqlRowsWritten).toBe(lines[at]?.storeRows);
    expect(summary.sqlRowsWritten).toBeGreaterThan(summary.saves);
    expect(summary.alarmRequests).toBeGreaterThan(0);

    expect(await tables(production)).toEqual([
      "run_call",
      "run_envelope",
      "run_lifecycle",
      "run_purge",
      "run_record",
      "run_settled",
      "run_start",
    ]);
    expect(await diagnosticsAnswer(production)).toEqual(noDiagnostics);
  }, 20_000);

  it.each([
    {
      refusal: "the application does not authorize",
      runId: "production-log-authorization-refused",
      start: {},
      answers: { status: 403, error: "runtime_delivery_unauthorized" },
      stream: "log",
      failure: "refusal",
    },
    {
      refusal: "naming a profile its execution does not accept",
      runId: "production-log-profile",
      start: { profile: "unlisted-v1" },
      answers: { status: 409, error: "connection_profile_unavailable" },
      stream: "log",
      failure: "refusal",
    },
    {
      refusal: "with settings its execution does not take",
      runId: "production-log-settings",
      start: { executionSettings: {} },
      answers: { status: 400, error: "invalid_execution_settings" },
      stream: "log",
      failure: "refusal",
    },
    {
      refusal: "whose application never answers its authorization",
      runId: "production-log-authorization-unanswered",
      start: {},
      answers: { status: 503, error: "runtime_delivery_unavailable" },
      stream: "error",
      failure: "refusal",
    },
    {
      refusal: "its host fails with a defect",
      runId: "production-log-authorization-broken",
      start: {},
      answers: { status: 500, error: "runtime_controller_failed" },
      stream: "error",
      failure: "defect",
    },
  ])(
    "Realtime · a Start $refusal leaves one line in production, on the $stream stream, and nothing in its object",
    async ({ runId, start, answers, stream, failure }) => {
      await setClock(runId, now);

      expect(
        await answer(
          runtime.startRun({
            ...startBody(runId, providerLedSelection, withoutFarewellInput()),
            ...start,
          }),
        ),
      ).toMatchObject({ refused: answers });

      expect(await telemetry(runId)).toMatchObject([
        {
          stream,
          entry: {
            service: "voiceflare-runtime",
            runId,
            at: now,
            kind: "runtime.start_failed",
            version: 3,
            payload: { ...answers, failure, runId },
          },
          // Not one row was written.
          storeRows: 0,
        },
      ]);
      expect(await held(runId)).toEqual(nothingHeld);
      expect(await diagnosticsAnswer(runId)).toEqual(noDiagnostics);
    },
  );

  it.each([
    { broken: "is no JSON", runId: "row-text-production-log", rewrite: () => "<an answer>" },
    {
      broken: "holds its words in another shape",
      runId: "row-shape-production-log",
      rewrite: (row: string) => row.replace('"<an answer>"', '["<an answer>"]'),
    },
  ])(
    "Realtime · a stored row of the participant's words that $broken is reported in production without them",
    async ({ runId, rewrite }) => {
      await setClock(runId, now);
      const { openai } = await goLive(runId, providerLedSelection, withoutFarewellInput());
      openai.turn("item-1", "<an answer>");
      await openai.settle();
      const row = (await rows(runId, "run_record")).find((each) => each.includes("<an answer>"));
      await rewriteRows(runId, "run_record", () => rewrite(row ?? ""));
      expect((await rows(runId, "run_record")).join()).toContain("<an answer>");
      await evict(runId);
      expect(await state(runId)).toMatchObject({ completion: { outcome: "failed" } });

      const lines = await telemetry(runId);
      expect(lines.filter(({ stream }) => stream === "error")).toMatchObject([
        {
          entry: {
            runId,
            kind: "run.stored_state_undecodable",
            payload: { kind: "record_change" },
          },
        },
      ]);
      expect(JSON.stringify(lines)).not.toContain("<an answer>");
    },
  );

  it("Realtime · production's line of a stored row that no longer decodes, once the Run's delivery had settled, goes to the log stream: a wake with nothing left to tell", async () => {
    const runId = "settled-undecodable-production-log";
    await answeredAndStopped(runId);
    expect(await settledAt(runId)).toEqual([now]);
    await rewriteRows(runId, "run_lifecycle", () => "{");
    await evict(runId);
    expect(await state(runId)).toMatchObject({ completion: { outcome: "failed" } });

    expect(
      (await telemetry(runId))
        .filter(({ entry }) => entry.kind === "run.stored_state_undecodable")
        .map(({ stream, entry: { version, payload } }) => ({
          stream,
          version,
          kind: payload.kind,
          claimed: payload.version,
          settled: payload.settled,
        })),
    ).toEqual([
      { stream: "log", version: 3, kind: "lifecycle", claimed: "unknown", settled: true },
    ]);
  });

  it("Realtime · production's lines still name a Run whose Start no longer decodes, by its envelope: the one that says it failed, its hang-up's and its delivery's", async () => {
    const runId = "unread-start-production-log";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    const before = (await telemetry(runId)).length;
    await probe(runId, "receiver?answers=refuses");
    await rewriteRows(runId, "run_start", () => "{");
    await evict(runId);
    expect(await state(runId)).toMatchObject({ completion: { outcome: "failed" } });

    const since = async () =>
      (await telemetry(runId))
        .slice(before)
        .map(({ entry }) => ({ runId: entry.runId, kind: entry.kind }))
        .toSorted((left, right) => left.kind.localeCompare(right.kind));

    await expect.poll(since).toEqual([
      { runId, kind: "realtime.close_finished" },
      { runId, kind: "run.stored_state_undecodable" },
      { runId, kind: "runtime.publication_blocked" },
    ]);
  });
});

/** Gemini's session, which the test plays, says these server messages, one after the other. */
const geminiSays = (runId: string, ...messages: readonly ScriptedMessage[]) =>
  probe(runId, "gemini", { method: "POST", body: JSON.stringify(messages) });

/** What Gemini says of the participant's voice, and one piece of a transcript. */
const activity = (type: "ACTIVITY_START" | "ACTIVITY_END") => ({ voiceActivity: { type } });
const heard = (text: string) => ({ serverContent: { inputTranscription: { text } } });

/** One piece of the agent's transcript, on 100 ms of its audio. */
const spoken = (text: string) => ({
  serverContent: {
    modelTurn: {
      parts: [
        {
          inlineData: {
            mimeType: "audio/pcm;rate=24000",
            data: Buffer.alloc(4_800).toString("base64"),
          },
        },
      ],
    },
    outputTranscription: { text },
  },
});

const turnComplete = { serverContent: { turnComplete: true } } as const;

describe("Gemini Live · transcript fragments through the host", () => {
  /** A conversation whose transcripts come in pieces, a second or so apart, ended by a Stop. */
  const converse = async (runId: string) => {
    await setClock(runId, now);
    await goLiveOverWsMedia(runId, "gemini-live", () => geminiSays(runId, { setupComplete: {} }));
    const startedAt = now;
    const at = (seconds: number) => setClock(runId, startedAt + seconds * 1_000);

    await at(1);
    await geminiSays(runId, spoken("<the ope"));
    await at(2);
    await geminiSays(
      runId,
      spoken("ning>"),
      { serverContent: { generationComplete: true } },
      turnComplete,
    );
    await at(3);
    await geminiSays(runId, activity("ACTIVITY_START"), heard("<an "));
    await at(4);
    await geminiSays(runId, heard("answer>"), activity("ACTIVITY_END"));
    // Their speech over, a transcript is their whole turn's.
    await geminiSays(runId, heard("<the whole answer>"));
    await at(5);
    await geminiSays(
      runId,
      spoken("<a reply"),
      { serverContent: { interrupted: true } },
      turnComplete,
    );
    // Neither transcript closes before the Stop.
    await at(6);
    await geminiSays(runId, activity("ACTIVITY_START"), heard("<cut "));
    await at(7);
    await geminiSays(runId, spoken("<cut short"));
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");

    return startedAt;
  };

  const unclosedFrom = (startedAt: number) => [
    {
      providerEventType: "input_transcript",
      firstFragmentAt: startedAt + 6_000,
      fragmentCount: 1,
    },
    {
      providerEventType: "output_transcript",
      firstFragmentAt: startedAt + 7_000,
      fragmentCount: 1,
    },
  ];

  it("Gemini Live · a transcript's fragments have no record of their own: the message that closes them carries the first one's time and their count, and the summary those nothing closed", async () => {
    const runId = "scripted-gemini-fragments";
    const startedAt = await converse(runId);
    const rows = await routeRows(runId);

    const payloadsOf = (kind: string) =>
      rows.flatMap((row): unknown[] => (row.kind === kind ? [JSON.parse(row.payload)] : []));

    const from = (seconds: number, fragmentCount: number) => ({
      firstFragmentAt: startedAt + seconds * 1_000,
      fragmentCount,
    });

    expect(
      payloadsOf("gemini_live.provider_message").map((payload) =>
        strictly(geminiLiveDiagnostics["gemini_live.provider_message"])(payload),
      ),
    ).toEqual([
      { kinds: ["setupComplete"], events: ["setup_complete"], turn: null },
      { kinds: ["serverContent"], events: ["generation_complete"], turn: 1 },
      {
        kinds: ["serverContent"],
        events: ["turn_complete"],
        turn: 1,
        outputFragments: from(1, 2),
      },
      { kinds: ["voiceActivity"], events: ["activity_start"], turn: null },
      {
        kinds: ["voiceActivity"],
        events: ["activity_end"],
        turn: null,
        inputFragments: from(3, 2),
      },
      { kinds: ["serverContent"], events: ["input_transcript"], turn: null },
      {
        kinds: ["serverContent"],
        events: ["interrupted"],
        turn: 2,
        outputFragments: from(5, 1),
      },
      { kinds: ["serverContent"], events: ["turn_complete"], turn: 2 },
      { kinds: ["voiceActivity"], events: ["activity_start"], turn: null },
    ]);
    expect(
      new Set(
        rows.flatMap(({ kind, version }) =>
          kind === "gemini_live.provider_message" ? [version] : [],
        ),
      ),
    ).toEqual(new Set([3]));
    expect(payloadsOf("run.summary")).toMatchObject([
      { unclosedFragments: unclosedFrom(startedAt) },
    ]);

    // A pass that only took in a fragment has no record; one that filed the words it brought has.
    const passes = payloadsOf("run.pass").map((payload) =>
      strictly(hostDiagnostics["run.pass"])(payload),
    );
    expect(
      passes.filter(
        ({ event, wrote, commands }) => event === null && !wrote && commands.length === 0,
      ),
    ).toEqual([]);
    expect(
      passes.flatMap(({ filed }) => filed.filter(({ kind }) => kind === "participant_text")),
    ).toEqual([
      { kind: "participant_text", id: "input-1" },
      { kind: "participant_text", id: "input-2" },
    ]);
  });

  it("Gemini Live · production emits none of Gemini's messages, and its summary names the fragments nothing closed", async () => {
    const runId = "scripted-gemini-production-log";
    const startedAt = await converse(runId);
    const lines = (await telemetry(runId)).map(({ entry }) => entry);

    expect(lines.filter(({ kind }) => kind === "gemini_live.provider_message")).toEqual([]);
    expect(
      lines.flatMap(({ kind, payload }) => (kind === "run.summary" ? [payload] : [])),
    ).toMatchObject([
      {
        diagnosticLog: { failedEmissions: 0, droppedRecords: 0 },
        unclosedFragments: unclosedFrom(startedAt),
      },
    ]);
    expect(await tables(runId)).not.toContain("diagnostic_log");
  });
});

/**
 * Cloudflare keeps at most 256 KB of log data for one request, and records nothing more of it past
 * that: a Durable Object's media socket is one request for the whole call (#220). Production's lines
 * of a long, busy call keep well within it, so that its last lines, its summary among them, are kept.
 */
const logLimitBytes = 256 * 1024;

/** The headroom a long call's lines keep: a quarter of the limit at most. */
const longCallBudgetBytes = logLimitBytes / 4;

/** The bytes production's lines take, each written as its JSON on a line of its own. */
const lineBytes = (lines: Awaited<ReturnType<typeof telemetry>>) =>
  lines.reduce(
    (sum, { entry }) => sum + new TextEncoder().encode(`${JSON.stringify(entry)}\n`).byteLength,
    0,
  );

/**
 * How many participant turns a long, busy call takes: a turn every 5 s for 10 minutes, as long as a
 * Gemini Live call may last.
 */
const longCallTurns = 120;

/**
 * How many of ordered steps' turns on Cascade a test plays, each judged once its question played,
 * which its stand-in's providers answer only after their simulated round trips: the rest of a long
 * call is counted at its largest decision's line.
 */
const judgedTurns = 30;

describe("Production's lines over a long, busy call", () => {
  it("Realtime · a call of many turns, each reply calling a tool the design never declared, then its farewell, keeps its lines within a quarter of Cloudflare's per-request limit", async () => {
    const runId = "long-call-production-log";
    await setClock(runId, now);
    const { openai } = await goLive(runId, providerLedSelection, sampleFarewellInput());
    openai.reply(openai.latest(), "<opening question>");
    await openai.settle();

    for (let turn = 1; turn <= longCallTurns; turn += 1) {
      const reply = `auto-${String(turn)}`;
      openai.turn(`item-${String(turn)}`, "<an answer>");
      openai.send({ type: "response.created", response: { id: reply, metadata: null } });
      openai.call(reply, "look_up_the_venue");
      openai.reply(reply, "<a follow-up question>");

      if (turn % 20 === 0) await openai.settle();
    }

    openai.send({ type: "response.created", response: { id: "resp-last", metadata: null } });
    openai.speak("resp-last", "<a last question>");
    openai.call("resp-last", "finish");
    openai.finish("resp-last", "<a last question>");
    openai.send({ type: "output_audio_buffer.stopped", response_id: "resp-last" });
    await openai.settle();
    openai.reply(openai.latest(), sampleFarewell);
    await openai.settle();
    await advance(runId, 2_000);
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");

    const lines = await telemetry(runId);
    const kinds = lines.map(({ entry }) => entry.kind);

    // Every turn's tool call has its line, and the summary and the closing's assessment come last.
    expect(kinds.filter((kind) => kind === "runtime.tool_call_handled")).toHaveLength(
      longCallTurns + 1,
    );
    expect(kinds).toContain("run.summary");
    expect(kinds).toContain("conversation.closing_assessment");
    expect(lineBytes(lines)).toBeLessThan(longCallBudgetBytes);
  }, 30_000);

  it("Gemini Live · a call of many turns, each model turn calling a tool the design never declared, keeps its lines within a quarter of Cloudflare's per-request limit", async () => {
    const runId = "scripted-gemini-long-call-production-log";
    await setClock(runId, now);
    await goLiveOverWsMedia(runId, "gemini-live", () => geminiSays(runId, { setupComplete: {} }));
    await geminiSays(runId, spoken("<the opening>"), turnComplete);

    for (let turn = 1; turn <= longCallTurns; turn += 1)
      await geminiSays(
        runId,
        activity("ACTIVITY_START"),
        heard("<an answer>"),
        activity("ACTIVITY_END"),
        spoken("<a follow-up question>"),
        { toolCall: { functionCalls: [{ id: `fc-${String(turn)}`, name: "look_up_the_venue" }] } },
        turnComplete,
      );

    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");

    const lines = await telemetry(runId);
    const kinds = lines.map(({ entry }) => entry.kind);

    expect(kinds.filter((kind) => kind === "runtime.tool_call_handled")).toHaveLength(
      longCallTurns,
    );
    expect(kinds).toContain("run.summary");
    expect(lineBytes(lines)).toBeLessThan(longCallBudgetBytes);
  }, 30_000);

  it("Cascade · an ordered-steps call whose every turn is decided by TypeSafe's Jev on both its questions, with each answer's probability, keeps the lines of a long call within a quarter of Cloudflare's per-request limit", async () => {
    const runId = "long-call-ordered-steps-production-log";
    // The stand-in hears these turns, one per 400 ms of the page's audio; only the last is done.
    const heard = [
      ...Array.from({ length: judgedTurns - 1 }, (_, turn) => `<answer ${String(turn + 1)}>`),
      "<now I am done>",
    ];
    await setClock(runId, now);

    const started = await answer(
      runtime.startRun({
        runId,
        profile: "ws-media-v1",
        selection: {
          conversation: { id: "ordered-steps", version: 1 },
          execution: { id: "cascade", version: 1 },
        },
        connection: { exchangeId: `exchange-${runId}` },
        execution: {
          agentInput: {
            contract: "ordered-steps-input/v1",
            instructions: `<shared instructions> [stand-in:turns=${heard.join("|")}]`,
            // Long enough for every turn: each takes 3 s of the test's time.
            durationMs: 900_000,
            farewell: "<farewell>",
            stepCompleteDescription: "<step complete>",
            wantsToStopDescription: "<wants to stop>",
            steps: [
              { id: "talks", instructions: "<talks>", maxTurns: "unbounded" },
              { id: "venue", instructions: "<venue>" },
            ],
          },
        },
        startupExpiresAt: now + 30_000,
        interruption: "allowed",
        executionSettings: {
          ...cascadeRecommendedSettings,
          decisionModel: { provider: "typesafe", model: "jev-latest", threshold: 0.5 },
        },
        language: "en",
      }),
    );
    const attached = await attach(runId, attachmentProtocols(attachmentTokenOf(started)));
    const media = attached.webSocket;

    if (media === null) throw new Error(`no media attachment: ${String(attached.status)}`);
    media.accept();
    openSockets.push(media);
    await answer(runtime.reportMediaReady(runId));
    await expect.poll(async () => (await state(runId)).phase).toBe("live");

    /** How many records of `kind` the Run recorded, read alone. */
    const recordedCount = async (kind: string) =>
      Schema.Int.pipe(read)(await (await probe(runId, `recorded-count?kind=${kind}`)).json());

    const decisions = () => recordedCount("conversation.decision");

    /** How many of the agent's outputs had all their audio. */
    const spoken = () => recordedCount("cascade.output_audio");

    /**
     * Each question has all its audio and plays to its end, 3 s on, before the participant answers
     * it, so that each answer is heard and judged by the decision model; the page stays present.
     */
    const questionHeard = async (questions: number) => {
      await expect.poll(spoken, { interval: 2, timeout: 5_000 }).toBe(questions);
      await answer(runtime.reportPresence(runId, true));
      await advance(runId, 3_000);
    };

    await questionHeard(1);

    for (let turn = 1; turn <= judgedTurns; turn += 1) {
      // 400 ms of the page's audio, in its 20 ms frames: the stand-in hears the next turn.
      for (let frame = 0; frame < 20; frame += 1) media.send(new ArrayBuffer(640));
      await expect.poll(decisions, { interval: 2, timeout: 5_000 }).toBe(turn);

      if (turn < judgedTurns) await questionHeard(turn + 1);
    }

    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");

    const lines = await telemetry(runId);
    const kinds = lines.map(({ entry }) => entry.kind);

    const decided = lines.filter(({ entry }) => entry.kind === "conversation.decision");

    // Every turn was heard and judged: each decision names the observation's answers.
    expect(new Set(decided.map(({ entry }) => JSON.stringify(entry.payload.source)))).toEqual(
      new Set(['"observation"']),
    );
    expect(decided).toHaveLength(judgedTurns);
    expect(kinds).toContain("run.summary");

    // The rest of a long call's turns each add a decision no larger than the largest one here.
    const largestDecision = Math.max(...decided.map((line) => lineBytes([line])));
    expect(lineBytes(lines) + (longCallTurns - judgedTurns) * largestDecision).toBeLessThan(
      longCallBudgetBytes,
    );
  }, 30_000);
});

describe("Realtime · the object's storage and its purge through the host", () => {
  it("Realtime · an object no Start reached creates no table, writes nothing and sets no alarm, whether its state is read, it wakes again or its alarm fires", async () => {
    const runId = "purge-fresh";
    await setClock(runId, now);

    expect({ read: await stateStatus(runId), ...(await held(runId)) }).toEqual({
      read: 404,
      ...nothingHeld,
    });

    await evict(runId);
    expect({ read: await stateStatus(runId), ...(await held(runId)) }).toEqual({
      read: 404,
      ...nothingHeld,
    });

    await probe(runId, "alarm");
    expect(await held(runId)).toEqual(nothingHeld);
    expect(await storeWrites(runId)).toEqual([]);
  });

  it.each([
    ["in memory", "log-retention", async () => undefined],
    ["evicted", "purge-evicted", evict],
  ] as const)(
    "Realtime · 7 days after its result was delivered, the alarm deletes everything an object %s stored, and its alarm; nothing goes out again",
    async (_life, runId, leave) => {
      await answeredAndStopped(runId);
      const purgeAt = now + purgeTtlMs;
      await expect.poll(async () => (await evidence(runId)).alarmAt).toBe(purgeAt);

      // The Record's changes load in order with no table of SQLite's own to count them.
      expect(await tables(runId)).toEqual([
        "diagnostic_log",
        "run_call",
        "run_envelope",
        "run_lifecycle",
        "run_purge",
        "run_record",
        "run_settled",
        "run_start",
      ]);

      await leave(runId);
      await setClockAsleep(purgeAt - 1);
      await probe(runId, "alarm");
      // An alarm that fires before its time is set again, and deletes nothing.
      expect((await evidence(runId)).alarmAt).toBe(purgeAt);
      expect(await state(runId)).toMatchObject({ phase: "ended" });

      const before = await evidence(runId);
      await leave(runId);
      await setClockAsleep(purgeAt);
      await probe(runId, "alarm");

      expect({ read: await stateStatus(runId), ...(await held(runId)) }).toEqual({
        read: 404,
        ...nothingHeld,
      });

      const after = await evidence(runId);
      expect({ hangups: after.hangups, deliveries: after.deliveries }).toEqual({
        hangups: before.hangups,
        deliveries: before.deliveries,
      });
      // The records waiting when the storage went, and the timer that would write them, went too.
      expect(after.recorded).toEqual(before.recorded);
    },
    15_000,
  );

  it("Realtime · an expired Run whose rows no longer decode, as after a deploy that moved their version, is deleted when its object wakes, never failed again nor hung up", async () => {
    const byAlarm = "purge-undecodable-alarm";
    const byRead = "purge-undecodable-read";

    for (const runId of [byAlarm, byRead]) {
      await answeredAndStopped(runId);
      await rewriteRows(runId, "run_lifecycle", (row) => row.replace('"version":1', '"version":3'));
    }

    const before = { alarm: await evidence(byAlarm), read: await evidence(byRead) };
    await evict(byAlarm);
    await evict(byRead);
    await setClockAsleep(now + purgeTtlMs);
    await probe(byAlarm, "alarm");

    expect(await stateStatus(byRead)).toBe(404);

    for (const [runId, was] of [
      [byAlarm, before.alarm],
      [byRead, before.read],
    ] as const) {
      const { hangups, deliveries, recorded } = await evidence(runId);
      expect(await held(runId)).toEqual(nothingHeld);
      expect({ hangups, deliveries, recorded }).toEqual({
        hangups: was.hangups,
        deliveries: was.deliveries,
        recorded: was.recorded,
      });
    }
  }, 15_000);

  it("Realtime · a Run whose stored state no longer decodes is deleted 7 days after its failed result was delivered", async () => {
    const runId = "purge-failed";
    await setClock(runId, now);
    await goLive(runId, providerLedSelection, withoutFarewellInput());
    await rewriteRows(runId, "run_start", () => "{");
    await evict(runId);
    expect(await state(runId)).toMatchObject({ completion: { outcome: "failed" } });

    // Its envelope still names its receiver, which stores its result at once.
    const purgeAt = (await storedFailureAt(runId)) + purgeTtlMs;
    await expect.poll(async () => (await evidence(runId)).alarmAt).toBe(purgeAt);
    await setClock(runId, purgeAt);
    await probe(runId, "alarm");

    expect(await held(runId)).toEqual(nothingHeld);
  });

  it("Realtime · a Start refused before any Run leaves its record, which outlives its object and goes with everything else 7 days after the refusal", async () => {
    const runId = "log-authorization-refused";
    await setClock(runId, now);
    const purgeAt = now + purgeTtlMs;

    const refuse = async () =>
      answer(runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())));

    expect(await refuse()).toMatchObject({ refused: { status: 403 } });
    await evict(runId);
    expect((await logRows(runId))?.map(({ kind }) => kind)).toEqual(["runtime.start_failed"]);
    expect(await held(runId)).toEqual({
      tables: ["diagnostic_log", "run_purge"],
      alarmAt: purgeAt,
    });

    // Another refusal, a day on, never moves the purge.
    await setClock(runId, now + purgeTtlMs / 7);
    expect(await refuse()).toMatchObject({ refused: { status: 403 } });
    expect((await logRows(runId))?.length).toBe(2);
    expect((await evidence(runId)).alarmAt).toBe(purgeAt);

    await setClock(runId, purgeAt);
    await probe(runId, "alarm");
    expect(await held(runId)).toEqual(nothingHeld);

    // The object starts over: a later refusal leaves its own record, with a purge of its own.
    expect(await refuse()).toMatchObject({ refused: { status: 403 } });
    expect((await logRows(runId))?.length).toBe(1);
    expect((await evidence(runId)).alarmAt).toBe(purgeAt + purgeTtlMs);
  });

  it("Realtime · a fence holds for 7 days from the last answer that it was not accepted, whatever else asks; once it is deleted, only the application's confirmation guards a late Start", async () => {
    const runId = "purge-fenced";
    await setClock(runId, now);
    const firstPurgeAt = now + purgeTtlMs;

    const start = async () =>
      answer(runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())));

    expect(await answer(runtime.stopFailedStart(runId))).toMatchObject({
      value: { acceptance: "not_accepted" },
    });
    expect(await held(runId)).toEqual({
      tables: ["run_fence", "run_purge"],
      alarmAt: firstPurgeAt,
    });

    // A Start refused by the fence moves nothing; the application asking again holds it 7 days on.
    await evict(runId);
    const askedAt = firstPurgeAt - 1;
    await setClock(runId, askedAt);
    expect(await start()).toMatchObject({ refused: { error: "runtime_start_not_accepted" } });
    expect((await evidence(runId)).alarmAt).toBe(firstPurgeAt);
    expect(await answer(runtime.resolveStartAcceptance(runId))).toEqual({ value: "not_accepted" });
    const purgeAt = askedAt + purgeTtlMs;
    expect((await evidence(runId)).alarmAt).toBe(purgeAt);
    const asked = (await evidence(runId)).targets.length;

    // The refused Start's record is kept with the fence, and goes with it.
    await setClock(runId, firstPurgeAt);
    await probe(runId, "alarm");
    expect(await held(runId)).toEqual({
      tables: ["diagnostic_log", "run_fence", "run_purge"],
      alarmAt: purgeAt,
    });

    await setClock(runId, purgeAt);
    await probe(runId, "alarm");
    expect(await held(runId)).toEqual(nothingHeld);

    expect(await start()).toMatchObject({ value: { acceptance: "accepted" } });
    // The application was asked to confirm it, as it is for any Start.
    expect((await evidence(runId)).targets.length).toBeGreaterThan(asked);
  });

  it("Realtime · a fence stored on an object whose purge a refused Start scheduled puts it off to its own 7 days", async () => {
    const runId = "purge-fence-after-authorization-refused";
    await setClock(runId, now);
    const refusedPurgeAt = now + purgeTtlMs;

    expect(
      await answer(
        runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
      ),
    ).toMatchObject({ refused: { status: 403 } });
    expect(await held(runId)).toEqual({
      tables: ["diagnostic_log", "run_purge"],
      alarmAt: refusedPurgeAt,
    });

    // A second before the refusal's purge, the application's required stop stores a fence.
    const fencedAt = refusedPurgeAt - 1_000;
    await setClock(runId, fencedAt);
    expect(await answer(runtime.stopFailedStart(runId))).toMatchObject({
      value: { acceptance: "not_accepted" },
    });
    const fenced = {
      tables: ["diagnostic_log", "run_fence", "run_purge"],
      alarmAt: fencedAt + purgeTtlMs,
    };
    expect(await held(runId)).toEqual(fenced);

    await evict(runId);
    await setClock(runId, refusedPurgeAt);
    await probe(runId, "alarm");
    expect(await held(runId)).toEqual(fenced);

    await setClock(runId, fencedAt + purgeTtlMs);
    await probe(runId, "alarm");
    expect(await held(runId)).toEqual(nothingHeld);
  });

  it("Realtime · a Start refused while the expired storage is being deleted reads and schedules nothing of it; what the object stores once it is gone has a purge of its own", async () => {
    const runId = "purge-raced";
    await answeredAndStopped(runId);
    const purgeAt = now + purgeTtlMs;
    await expect.poll(async () => (await evidence(runId)).alarmAt).toBe(purgeAt);
    const before = await evidence(runId);

    await probe(runId, "hold-deletion?on=1");
    await setClockAsleep(purgeAt);
    const purge = probe(runId, "alarm");
    await probe(runId, "deletion-reached");

    const later = startBody(runId, providerLedSelection, withoutFarewellInput());
    const purging = { status: 503, error: "runtime_controller_purging" };
    expect(await answer(runtime.startRun(later))).toMatchObject({ refused: purging });
    expect(await answer(runtime.continueConnection(runId, later.connection))).toMatchObject({
      refused: purging,
    });
    const whileDeleting = (await evidence(runId)).alarmAt;
    await probe(runId, "hold-deletion?on=0");
    await purge;
    expect({ whileDeleting, ...(await held(runId)) }).toEqual({
      whileDeleting: null,
      ...nothingHeld,
    });

    // A Start whose input the design refuses leaves its record, all the object holds then.
    await setClock(runId, purgeAt + 1_000);
    const refused = startBody(runId, providerLedSelection, { contract: "unlisted-input/v1" });
    expect(await answer(runtime.startRun(refused))).toMatchObject({
      refused: { status: 400, error: "invalid_conversation_input" },
    });
    expect(await held(runId)).toEqual({
      tables: ["diagnostic_log", "run_purge"],
      alarmAt: purgeAt + 1_000 + purgeTtlMs,
    });

    // A fence stored after it holds for its own 7 days.
    await setClock(runId, purgeAt + 2_000);
    expect(await answer(runtime.resolveStartAcceptance(runId))).toEqual({ value: "not_accepted" });
    expect(await held(runId)).toEqual({
      tables: ["diagnostic_log", "run_fence", "run_purge"],
      alarmAt: purgeAt + 2_000 + purgeTtlMs,
    });

    const after = await evidence(runId);
    expect({ hangups: after.hangups, deliveries: after.deliveries }).toEqual({
      hangups: before.hangups,
      deliveries: before.deliveries,
    });
  });

  it("Realtime · while the storage refuses its deletion and the alarm for the next attempt, each call asks for that alarm again, and one past the attempt's time deletes the storage itself", async () => {
    const runId = "purge-unarmed";
    await answeredAndStopped(runId);
    const purgeAt = now + purgeTtlMs;
    await expect.poll(async () => (await evidence(runId)).alarmAt).toBe(purgeAt);
    const kept = await tables(runId);
    const before = await evidence(runId);
    const hour = 3_600_000;
    const start = startBody(runId, providerLedSelection, withoutFarewellInput());

    await probe(runId, "refuse-deletion?on=1");
    await probe(runId, "refuse-alarm?on=1");
    await setClock(runId, purgeAt);
    await probe(runId, "alarm");
    expect(await held(runId)).toEqual({ tables: kept, alarmAt: null });

    // While the platform refuses any alarm, a call is refused and leaves none.
    await setClock(runId, purgeAt + 60_000);
    expect(await answer(runtime.startRun(start))).toMatchObject({
      refused: { status: 503, error: "runtime_controller_purging" },
    });
    expect((await evidence(runId)).alarmAt).toBeNull();

    // Once it takes them again, the next call, a read of the state, asks for it.
    await probe(runId, "refuse-alarm?on=0");
    expect(await stateStatus(runId)).toBe(404);
    expect(await held(runId)).toEqual({ tables: kept, alarmAt: purgeAt + hour });

    // That attempt fails too, and its own next attempt's alarm is refused as well.
    await probe(runId, "refuse-alarm?on=1");
    await setClock(runId, purgeAt + hour);
    await probe(runId, "alarm");
    expect((await evidence(runId)).alarmAt).toBeNull();

    // Past that attempt's time, with nothing to wake it, a call deletes the storage first.
    await probe(runId, "refuse-deletion?on=0");
    await probe(runId, "refuse-alarm?on=0");
    const recoveredAt = purgeAt + 2 * hour;
    await setClock(runId, recoveredAt);
    expect(await answer(runtime.resolveStartAcceptance(runId))).toEqual({ value: "not_accepted" });
    expect(await held(runId)).toEqual({
      tables: ["run_fence", "run_purge"],
      alarmAt: recoveredAt + purgeTtlMs,
    });

    const { hangups, deliveries } = await evidence(runId);
    expect({ hangups, deliveries }).toEqual({
      hangups: before.hangups,
      deliveries: before.deliveries,
    });
  });

  it("Realtime · a call OpenAI names once its Start failed, its object was purged and another Run took it, is hung up and stored nowhere", async () => {
    // Each Run's side connection is refused, so the Run OpenAI creates a call for ends at once.
    const runId = "purge-late-identity-refused-side";
    const start = () =>
      answer(runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())));
    await setClock(runId, now);

    // The first Start's creation stops waiting before OpenAI names its call.
    expect(await start()).toMatchObject({
      refused: { status: 502, error: "provider_call_failed", acceptance: "accepted" },
    });
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");
    const [settled = 0] = await settledAt(runId);
    await setClock(runId, settled + purgeTtlMs);
    await probe(runId, "alarm");
    expect(await held(runId)).toEqual(nothingHeld);

    expect(await start()).toMatchObject({ value: { acceptance: "accepted" } });
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");
    const taken = { calls: await rows(runId, "run_call"), ...(await held(runId)) };
    const { hangups } = await evidence(runId);

    expect(await (await probe(runId, "late-identity")).json()).toEqual({ named: true });
    await expect
      .poll(async () => (await evidence(runId)).hangups)
      .toEqual([...hangups, "rtc_late"]);

    expect({ calls: await rows(runId, "run_call"), ...(await held(runId)) }).toEqual(taken);
    expect(taken.calls.join()).toContain("rtc_purge_late_identity_refused_side");
    expect((await evidence(runId)).hangupRuns.at(-1)).toBe(runId);
  });

  it("Realtime · a Run started on an object purged in memory reports its own saves, rows and alarm requests, as production counts them", async () => {
    // Each Run's side connection is refused: it ends at once, and its result is delivered.
    const runId = "purge-warm-refused-side-production-log";

    const endsAtOnce = async () => {
      expect(
        await answer(
          runtime.startRun(startBody(runId, providerLedSelection, withoutFarewellInput())),
        ),
      ).toMatchObject({ value: { acceptance: "accepted" } });
      await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");
    };

    await setClock(runId, now);
    await endsAtOnce();
    // Its side connection was refused 4 ms on, when it ended.
    const purgeAt = now + 4 + purgeTtlMs;
    expect((await settledAt(runId)).map((at) => at + purgeTtlMs)).toEqual([purgeAt]);
    expect((await evidence(runId)).alarmAt).toBe(purgeAt);
    await setClock(runId, purgeAt);
    await probe(runId, "alarm");
    expect(await held(runId)).toEqual(nothingHeld);

    await endsAtOnce();
    const costs = (await telemetry(runId)).flatMap(({ entry }) => {
      if (entry.kind !== "run.summary") return [];
      const { saves, savedBytes, largestSave, sqlRowsWritten, alarmRequests } = strictly(
        hostDiagnostics["run.summary"],
      )(entry.payload);

      return [{ saves, savedBytes, largestSave, sqlRowsWritten, alarmRequests }];
    });

    // Both Runs did the same: the second's counts are its own alone.
    expect(costs).toHaveLength(2);
    expect(costs[0]?.sqlRowsWritten).toBeGreaterThan(costs[0]?.saves ?? Infinity);
    expect(costs[0]?.alarmRequests).toBeGreaterThan(0);
    expect(costs[1]).toEqual(costs[0]);
  });

  it.each([
    ["in memory", "purge-refused-memory", async () => undefined],
    ["evicted", "purge-refused-evicted", evict],
  ] as const)(
    "Realtime · while the storage of an expired object %s refuses its deletion, it answers no state and 503 to everything else, hangs up and delivers nothing, records each Start it refuses as an error and stores nothing of it, and is deleted at the hourly retry that succeeds",
    async (_life, runId, leave) => {
      await answeredAndStopped(runId);
      const purgeAt = now + purgeTtlMs;
      await expect.poll(async () => (await evidence(runId)).alarmAt).toBe(purgeAt);
      const before = await evidence(runId);
      const kept = await tables(runId);

      await probe(runId, "refuse-deletion?on=1");
      await leave(runId);
      await setClockAsleep(purgeAt);
      await probe(runId, "alarm");

      const purging = { status: 503, error: "runtime_controller_purging" };
      const start = startBody(runId, providerLedSelection, withoutFarewellInput());

      const operations = async () => ({
        state: await stateStatus(runId),
        start: await answer(runtime.startRun(start)),
        exchange: await answer(runtime.continueConnection(runId, start.connection)),
        stop: await answer(runtime.stopRun(runId, { endReason: "participant_stopped" })),
        presence: await answer(runtime.reportPresence(runId, true)),
        ready: await answer(runtime.reportMediaReady(runId)),
        requiredStop: await answer(runtime.stopFailedStart(runId)),
        acceptance: await answer(runtime.resolveStartAcceptance(runId)),
        events: await answer(runtime.openRunEvents(runId, { durationMs: "1000" })),
        attachment: (await attach(runId, ["ws-media-v1"])).status,
        diagnostics: (await platform.dispatchFetch(controller(runId, "diagnostics"))).status,
      });

      const refusedStart = {
        refused: {
          ...purging,
          runId,
          exchangeId: start.connection.exchangeId,
          acceptance: "unresolved",
        },
      };

      const everythingRefused = {
        state: 404,
        start: refusedStart,
        exchange: refusedStart,
        stop: { refused: purging },
        presence: { refused: purging },
        ready: { refused: purging },
        requiredStop: { refused: purging },
        acceptance: { refused: purging },
        events: { refused: purging },
        attachment: 503,
        diagnostics: 503,
      };

      const hour = 3_600_000;
      expect(await operations()).toEqual(everythingRefused);
      expect(await held(runId)).toEqual({ tables: kept, alarmAt: purgeAt + hour });

      // Refused again an hour on, it waits another.
      await setClock(runId, purgeAt + hour);
      await probe(runId, "alarm");
      expect(await operations()).toEqual(everythingRefused);
      expect(await held(runId)).toEqual({ tables: kept, alarmAt: purgeAt + 2 * hour });

      await probe(runId, "refuse-deletion?on=0");
      await setClock(runId, purgeAt + 2 * hour);
      await probe(runId, "alarm");
      expect({ read: await stateStatus(runId), ...(await held(runId)) }).toEqual({
        read: 404,
        ...nothingHeld,
      });

      const { hangups, deliveries, recorded, calls } = await evidence(runId);

      // Each Start refused while purging, once an hour, was recorded as the failure it answered, and
      // the repeated exchange, which names no Start, not at all; the tables and the alarm held
      // above say nothing was stored for either.
      const refusal = {
        kind: "runtime.start_failed",
        payload: {
          source: "runtime_controller",
          runId,
          operation: "connection",
          exchangeId: start.connection.exchangeId,
          error: "runtime_controller_purging",
          status: 503,
          failure: "refusal",
          acceptance: "unresolved",
          stage: "runtimeAccepted",
        },
      };

      expect({
        hangups,
        deliveries,
        recorded: recorded.slice(0, before.recorded.length),
        refused: recorded.slice(before.recorded.length).map(({ kind, payload }) => ({
          kind,
          payload: Schema.Unknown.pipe(read)(JSON.parse(payload)),
        })),
        calls,
      }).toEqual({
        hangups: before.hangups,
        deliveries: before.deliveries,
        recorded: before.recorded,
        refused: [refusal, refusal],
        calls: before.calls,
      });
    },
    20_000,
  );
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

const passSchema = hostDiagnostics["run.pass"];

const providerEventSchema = realtimeDiagnostics["realtime.provider_event_observed"];

describe("Realtime · the diagnostic catalog through the host", () => {
  it("Realtime · a scripted conversation's log opens with what ran, keeps one record per OpenAI message but its fragments, which the message's closing record counts, and links each pass to the message it handled", async () => {
    const runId = "log-catalog";
    await setClock(runId, now);
    const startedAt = now;

    const { openai } = await goLive(
      runId,
      providerLedSelection,
      withoutFarewellInput(),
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
    await answer(runtime.stopRun(runId, { endReason: "participant_stopped" }));
    await settleEnding(runId, openai);
    await expect.poll(async () => (await storedLifecycle(runId)).phase).toBe("delivered");
    const recorded = (await recordedRows(runId)).length;
    await expect
      .poll(async () => (await logRows(runId))?.length, { timeout: 5_000 })
      .toBe(recorded);
    const rows = decodedRows((await logRows(runId)) ?? []);

    // Every row is of a declared kind at the catalog's version, with its payload and nothing else:
    // no other envelope field, and the Start's diagnostics context only where the log
    // opens, with what ran.
    // `run.started` is at version 4 since its limits name the Start's silence limit, `run.summary`
    // at version 3 since it counts its saves' rows, and `realtime.provider_event_observed` at
    // version 3 since an error's message left it.
    expect(new Set(rows.map(({ kind, version }) => expectedVersion(kind) === version))).toEqual(
      new Set([true]),
    );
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
      kind: "run.started",
      payload: {
        combination: providerLedSelection,
        contract: "provider-led-input/v1",
        requested: {
          interruption: null,
          language: "fr",
          executionSettings: realtimeRecommendedSettings,
        },
        limits: { timeLimitMs: 300_000, startupExpiresAt: startedAt + 30_000 },
        runtimeVersion: "runtime-version-test",
        instructionsFingerprint: `sha256:${fingerprint}`,
        application: { surface: "lab", appResourceKind: "lab_run", appResourceId: runId },
      },
    });
    expect(JSON.stringify(rows)).not.toContain("<agent instructions>");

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
    const summary = rows.find(({ kind }) => kind === "run.summary");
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
      kind === "run.pass" ? [{ seq, ...passSchema.pipe(read)(payload) }] : [],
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

    const recordedAfterItsPass = named.filter(
      ({ seq, eventId }) =>
        !fragments.some((fragment) => fragment.eventId === eventId) &&
        !((seqOf.get(eventId) ?? Infinity) < seq),
    );

    expect(recordedAfterItsPass).toEqual([]);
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
