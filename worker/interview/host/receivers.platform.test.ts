/**
 * The host delivering to Lab's real receivers on workerd (Alchemy's local runtime), compared with
 * what package 7 stored for the same scenario. The platform runs the Runtime worker and Lab with
 * its D1 database and private callback binding, with the host as the Run's controller. OpenAI is
 * the Realtime test driver and its fake side connection; the test process plays OpenAI's side and
 * answers each command as OpenAI does. Time is real.
 *
 * Package 7's stored result for the scenario is frozen below: it was read from package 7's
 * `RunController` on the same platform, for the same events, before the switch-over deleted it
 * (#1080).
 */
import { Option, Schema } from "effect";
import { read, loose } from "../../shared/testing/schemaReads.ts";
import { build } from "esbuild";
import { runLab } from "../../lab/testing/labDatabase.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { originalRealtimeSelection } from "../../shared/contracts/conversationSelection.ts";
import type { StoredRuntimeTerminalResult } from "../../shared/contracts/runtimeTerminalResult.ts";
import type { D1DatabaseCapability } from "../../shared/persistence/runDiagnosticsD1.ts";
import { createTestLabD1Database } from "../../shared/testing/d1.ts";
import { buildLabBundle, type LabBundle } from "../../shared/testing/labBundle.ts";
import {
  PlatformSocket,
  startPlatform,
  type Platform as LocalPlatform,
} from "../../shared/testing/localPlatform.ts";
import { platformBuildOptions } from "../../shared/testing/platformBuild.ts";
import { createInterviewConversationInput } from "../../runtime/testing/interviewConversationPreset.ts";
import {
  sampleClosingSentence,
  sampleGoodbyeInput,
} from "../../runtime/testing/sampleInterviews.ts";
import { getLabRun } from "../../lab/persistence/labD1.ts";
import { createRuntimeTranscriptSnapshot } from "../../shared/runtimeTranscriptSnapshot.ts";
import { getLabTerminalResult } from "../../lab/persistence/labTerminalResults.ts";

type Variant = "host";

/** The provider's side as the Runtime worker reaches it: hang-ups and the results sent. */
const providerLog: string[] = [];
const sentResults = new Map<string, string[]>();

const driver = `
import { realtimeTestDriver } from "./worker/providers/openaiRealtime/testing/testDriver.ts";
import { providerSuccess } from "./worker/runtime/providerOutcomes.ts";
import { createFakeRealtimeSideConnection } from "./worker/providers/openaiRealtime/testing/fakeSideConnection.ts";
const peers = new Map();
const peerOf = (name) => peers.get(name);
function driverFor(env, name) {
  return realtimeTestDriver({
    createCall: async () => providerSuccess({ status: 201, answerSdp: "v=0\\r\\nanswer", responseContentType: "application/sdp", sessionLocation: "https://provider.test/rtc_" + name, sessionId: "rtc_" + name, upstreamRequestId: "req_call" }),
    connectSideband: async () => {
      const side = createFakeRealtimeSideConnection();
      peers.set(name, side.provider);
      return providerSuccess(side.connection);
    },
    hangUp: async () => {
      await env.PROVIDER.fetch("https://provider.test/hangup/" + name);
      return providerSuccess({ status: 204, upstreamRequestId: "req_hangup" });
    },
  });
}
// The composition's probes, which reach a Run's object; any other request is Runtime's.
function front(request, env) {
  const [, probe, name] = new URL(request.url).pathname.split("/");
  if (probe === "provider" || probe === "crash")
    return env.INTERVIEW_RUNTIME_CONTROLLER.getByName(name).fetch(new Request("https://controller.test/" + probe, request));
  return null;
}`;

const runtimes = {
  host: `
import { fullRuntime } from "./worker/runtime.local.ts";
import { Effect, Layer } from "effect";
import { InterviewHost } from "./worker/runtime/testing/platformHost.ts";
import { hostLayer } from "./worker/interview/host/hostLayer.ts";
import { HostDelivery } from "./worker/interview/host/services.ts";
import { RunDiagnosticLog } from "./worker/interview/host/diagnosticLog.ts";
import { createRuntimeHostDelivery } from "./worker/runtimeHostDelivery.ts";
import { ApplicationUnanswered } from "./worker/runtime/applicationCallbacks.ts";
import { withApplicationCallbacks } from "./worker/runtime/testing/applicationCallbacks.ts";
import { localRuntimeEntrypoint } from "./worker/runtime/testing/localRuntimeEntrypoint.ts";
const crashes = new Set();
export class Controller extends InterviewHost {
  constructor(ctx, env) {
    super(ctx, env);
    this.name = ctx.id.name;
  }
  layer(ctx, bound) {
    const name = ctx.id.name;
    // Lab's deliveries over its RPC methods, as a local Runtime makes them.
    const env = withApplicationCallbacks(bound);
    const real = createRuntimeHostDelivery(env);
    // The real transport; each result is reported before it goes out, and a Run set to crash
    // loses its object there: after the write, before the send.
    const delivery = Layer.succeed(HostDelivery, {
      ...real,
      deliver: (target, callback, delivered) => {
        if (callback !== "completeRun") return real.deliver(target, callback, delivered);
        // An object the alarm wakes has no name: the result names its Run.
        const reported = Effect.promise(() =>
          env.PROVIDER.fetch("https://provider.test/result/" + delivered.runId, { method: "POST", body: JSON.stringify(delivered) }),
        );
        return Effect.flatMap(reported, () => {
          if (!crashes.delete(name)) return real.deliver(target, callback, delivered);
          ctx.abort("crash_before_send");
          return Effect.fail(new ApplicationUnanswered({ cause: new Error("object lost") }));
        });
      },
    });
    const diagnosticLog = env.TEST_DIAGNOSTIC_LOG === "off" ? RunDiagnosticLog.off : RunDiagnosticLog.layer;
    return hostLayer(ctx, env, fullRuntime, { driver: driverFor(env, name), delivery, diagnosticLog });
  }
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/provider") return Promise.resolve(new Response(null, { status: 101, webSocket: peerOf(this.name) }));
    if (path === "/crash") { crashes.add(this.name); return Promise.resolve(Response.json({ ok: true })); }
    return super.fetch(request);
  }
}
export default localRuntimeEntrypoint(fullRuntime, front);`,
} as const satisfies Readonly<Record<Variant, string>>;

async function bundle(contents: string) {
  const result = await build({
    ...platformBuildOptions,
    stdin: { contents, resolveDir: process.cwd() },
  });

  return result.outputFiles[0]?.text ?? "";
}

type Platform = Readonly<{ platform: LocalPlatform; labDb: D1DatabaseCapability }>;

const platforms = new Map<Variant, Platform>();
let persistence: string;

/** The bundled workers: the runtime, and Lab as Alchemy builds it. */
type Scripts = Readonly<{ host: string; lab: LabBundle }>;

async function createPlatform(variant: Variant, scripts: Scripts) {
  const platform = await startPlatform({
    persist: join(persistence, variant),
    workers: [
      {
        name: "router",
        modules: [
          {
            name: "router.js",
            type: "ESModule",
            content: `export default { fetch(request, env) { return (new URL(request.url).hostname.startsWith("runtime.") ? env.RUNTIME : env.LAB).fetch(request); } };`,
          },
        ],
        compatibilityDate: "2026-06-05",
        serviceBindings: { LAB: "lab", RUNTIME: "runtime" },
      },
      {
        name: "runtime",
        modules: [{ name: "runtime.js", type: "ESModule", content: scripts[variant] }],
        compatibilityDate: "2026-06-05",
        compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
        bindings: {
          OPENAI_API_KEY: "synthetic-test",
          // The suite runs once more with the diagnostic log switched off (`vite.config.ts`).
          TEST_DIAGNOSTIC_LOG: process.env.EVENTPULSE_TEST_DIAGNOSTIC_LOG ?? "on",
        },
        durableObjects: { INTERVIEW_RUNTIME_CONTROLLER: "Controller" },
        serviceBindings: {
          Lab: "lab",
          PROVIDER: async (request: Request) => {
            const [, kind, name = ""] = new URL(request.url).pathname.split("/");

            if (kind === "result")
              sentResults.set(name, [...(sentResults.get(name) ?? []), await request.text()]);
            else providerLog.push(`${variant}:${String(kind)}:${name}`);

            return new Response(null, { status: 204 });
          },
        },
      },
      {
        name: "lab",
        modules: scripts.lab.modules,
        compatibilityDate: scripts.lab.compatibilityDate,
        compatibilityFlags: scripts.lab.compatibilityFlags,
        d1Databases: { LabDb: `${variant}-lab` },
        durableObjects: { LAB_STARTUP_DEADLINE: "LabStartupDeadline" },
        serviceBindings: { RUNTIME_WORKER: "runtime" },
      },
    ],
  });

  const labDb = platform.d1(`${variant}-lab`);
  const schema = createTestLabD1Database();

  try {
    const rows = await schema.d1
      .prepare(
        "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
      )
      .all();

    for (const row of Schema.Array(Schema.Struct({ sql: Schema.String })).pipe(read)(rows.results))
      await labDb.prepare(row.sql).run();
  } finally {
    schema.close();
  }

  platforms.set(variant, { platform, labDb });
}

beforeAll(async () => {
  persistence = await mkdtemp(join(tmpdir(), "interview-receivers-"));

  await createPlatform("host", {
    host: await bundle(driver + runtimes.host),
    lab: buildLabBundle(),
  });
}, 120_000);

afterAll(async () => {
  for (const { platform } of platforms.values()) await platform.dispose();

  if (persistence !== undefined) await rm(persistence, { recursive: true, force: true });
});

function platformOf(variant: Variant): Platform {
  const platform = platforms.get(variant);

  if (platform === undefined) throw new Error(`no ${variant} platform`);

  return platform;
}

const commandSchema = loose({
  type: Schema.String,
  event_id: Schema.String.pipe(Schema.optional),
  response_id: Schema.String.pipe(Schema.optional),
  session: Schema.Unknown.pipe(Schema.optional),
  response: loose({
    metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.NullOr, Schema.optional),
  }).pipe(Schema.optional),
});

/**
 * OpenAI's side of the side connection, as the test process plays it: it
 * answers each command as OpenAI does and sends the events a scenario speaks.
 */
class OpenAi {
  readonly #socket: PlatformSocket;
  readonly created: string[] = [];
  constructor(socket: PlatformSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      const parsed = Schema.decodeUnknownOption(commandSchema)(JSON.parse(String(event.data)));

      if (Option.isSome(parsed)) this.#answer(parsed.value);
    });
  }
  static async connect(variant: Variant, runId: string): Promise<OpenAi> {
    const { platform } = platformOf(variant);
    let socket: PlatformSocket | null = null;
    await expect
      .poll(async () => {
        const response = await platform.dispatchFetch(`https://runtime.test/provider/${runId}`, {
          headers: { Upgrade: "websocket" },
        });

        socket = response.webSocket;

        return socket !== null;
      })
      .toBe(true);

    if (socket === null) throw new Error("no provider socket");
    const accepted: PlatformSocket = socket;
    accepted.accept();

    return new OpenAi(accepted);
  }
  send(...events: readonly unknown[]) {
    if (this.#socket.readyState !== PlatformSocket.READY_STATE_OPEN) return;

    for (const event of events) this.#socket.send(JSON.stringify(event));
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
        const id = `resp-${String(this.created.length + 1)}`;
        this.created.push(id);
        this.send({
          type: "response.created",
          response: { id, metadata: command.response?.metadata ?? null },
        });

        return;
      }

      case "response.cancel":
        this.send({
          type: "response.done",
          response: { id: command.response_id, status: "cancelled" },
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
  /** The reply OpenAI created for the interviewer speaks `text`, ends and plays. */
  reply(responseId: string, item: string, text: string) {
    const place = { response_id: responseId, item_id: item, output_index: 0, content_index: 0 };
    this.send(
      { type: "response.output_audio_transcript.delta", ...place, delta: text },
      { type: "output_audio_buffer.started", response_id: responseId },
      { type: "response.output_audio_transcript.done", ...place, transcript: text },
      {
        type: "response.done",
        response: {
          id: responseId,
          status: "completed",
          output: [
            {
              type: "message",
              id: item,
              role: "assistant",
              content: [{ type: "audio", transcript: text }],
            },
          ],
          usage: {
            total_tokens: 3,
            input_tokens: 1,
            output_tokens: 2,
            input_token_details: {
              text_tokens: 1,
              audio_tokens: 0,
              image_tokens: 0,
              cached_tokens: 0,
              cached_tokens_details: { text_tokens: 0, audio_tokens: 0, image_tokens: 0 },
            },
            output_token_details: { text_tokens: 0, audio_tokens: 2 },
          },
        },
      },
      { type: "output_audio_buffer.stopped", response_id: responseId },
    );
  }
  /** The participant answers: OpenAI commits the item and transcribes it as `text`. */
  answer(item: string, previous: string, text: string) {
    this.send(
      { type: "input_audio_buffer.speech_started", item_id: item, audio_start_ms: 0 },
      { type: "input_audio_buffer.speech_stopped", item_id: item, audio_end_ms: 900 },
      { type: "input_audio_buffer.committed", item_id: item, previous_item_id: previous },
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: item,
        content_index: 0,
        transcript: text,
        usage: {
          type: "tokens",
          total_tokens: 7,
          input_tokens: 5,
          output_tokens: 2,
          input_token_details: { audio_tokens: 5, text_tokens: 0 },
        },
      },
    );
  }
  /** The interviewer's reply calls `name`, then ends. */
  call(responseId: string, name: string) {
    this.send(
      {
        type: "response.function_call_arguments.done",
        response_id: responseId,
        item_id: `${responseId}-call`,
        output_index: 1,
        call_id: `${responseId}-call`,
        name,
        arguments: "{}",
      },
      {
        type: "response.done",
        response: {
          id: responseId,
          status: "completed",
          output: [
            {
              type: "function_call",
              id: `${responseId}-call`,
              name,
              call_id: `${responseId}-call`,
              arguments: "{}",
            },
          ],
        },
      },
    );
  }
  close() {
    this.#socket.close(1000, "provider_end");
  }
}

async function runtimeState(variant: Variant, runId: string) {
  return loose({ phase: Schema.String }).pipe(read)(
    await (
      await platformOf(variant).platform.dispatchFetch(
        `https://runtime.test/_runtime/controllers/${runId}`,
      )
    ).json(),
  );
}

async function post<Body extends object>(variant: Variant, url: string, body: Body) {
  const response = await platformOf(variant).platform.dispatchFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  return response;
}

/** A stored transcript, as Lab keeps it: every field of each turn. */
const transcriptSchema = Schema.Struct({
  turns: Schema.Array(loose({ role: Schema.String, text: Schema.String })),
});

type Application = Readonly<{
  name: "lab";
  start(variant: Variant, attempt: string): Promise<string>;
  mediaReady(runId: string): string;
  stop(runId: string): Readonly<{ url: string; body: Readonly<{ endReason: string }> }>;
  result(variant: Variant, runId: string): Promise<StoredRuntimeTerminalResult | null>;
  transcript(variant: Variant, runId: string): Promise<(typeof transcriptSchema)["Type"] | null>;
}>;

const lab: Application = {
  name: "lab",
  async start(variant, attempt) {
    const started = await post(variant, "https://lab.test/_api/runtime/runs", {
      profile: "realtime-v1",
      connection: { exchangeId: attempt, input: { sdp: "v=0\r\n" } },
      selection: originalRealtimeSelection,
      agentInput: createInterviewConversationInput("<interview instructions>"),
    });

    expect(started.status, await started.clone().text()).toBe(200);

    return started.headers.get("X-Lab-Run-Id") ?? "";
  },
  mediaReady: (runId) => `https://lab.test/_api/runtime/runs/${runId}/media-ready`,
  stop: (runId) => ({
    url: `https://lab.test/_api/runtime/runs/${runId}/complete`,
    body: { endReason: "participant_stopped" },
  }),
  result: (variant, runId) => runLab(platformOf(variant).labDb, getLabTerminalResult(runId)),
  transcript: async (variant, runId) =>
    transcriptSchema.pipe(
      Schema.NullOr,
      read,
    )((await runLab(platformOf(variant).labDb, getLabRun(runId)))?.transcript ?? null),
};

/**
 * One Original interview on Realtime, the scenario package 7's result was frozen from: the interviewer's opening,
 * spoken with outer whitespace; an answer with outer whitespace and one whose transcription holds
 * no words; then the participant's Stop through the application, Ending answered as OpenAI
 * answers it, and the call hung up.
 */
async function interview(variant: Variant, application: Application, attempt: string) {
  const runId = await application.start(variant, attempt);
  const openai = await OpenAi.connect(variant, runId);
  await post(variant, application.mediaReady(runId), { runId });
  await expect.poll(async () => (await runtimeState(variant, runId)).phase).toBe("live");
  await expect.poll(() => openai.created.length).toBeGreaterThan(0);
  openai.reply(openai.created[0] ?? "", "msg-1", " Welcome. What stood out? ");
  openai.answer("item-1", "msg-1", "  The keynote, mostly.\n");
  openai.answer("item-2", "item-1", "   ");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const { url, body } = application.stop(runId);
  await (await post(variant, url, body)).text();
  await expect
    .poll(() => providerLog.includes(`${variant}:hangup:${runId}`), { timeout: 15_000 })
    .toBe(true);
  // OpenAI ends the session once the call is hung up, after the answers already on their way.
  await new Promise((resolve) => setTimeout(resolve, 250));
  openai.close();
  await expect.poll(() => application.result(variant, runId), { timeout: 20_000 }).not.toBeNull();

  return runId;
}

/** A stored result as two runtimes can agree on it: everything but when it happened. */
async function comparable(variant: Variant, application: Application, runId: string) {
  const result = await application.result(variant, runId);

  if (result === null || result.outcome === "failed_to_start") return { result };
  const { runId: _runId, liveAt, endedAt, ...rest } = result;

  return {
    result: rest,
    ordered: endedAt >= liveAt,
    transcript: await application.transcript(variant, runId),
  };
}

/**
 * The turns Lab stores for `interview`: package 7's text, kept as OpenAI gave it, each turn with
 * its step and ids since #1273: the opening is the reply the Run asked for, OpenAI's `resp-1`,
 * which accounts for 2 output tokens, and the answer OpenAI's committed `item-1`.
 */
const storedTranscript = {
  turns: [
    {
      role: "conversationAgent",
      text: " Welcome. What stood out? ",
      step: "interviewing",
      outputId: "reply-1",
      replyId: "resp-1",
      cut: false,
      outputTokens: 2,
    },
    {
      role: "participant",
      text: "  The keynote, mostly.\n",
      step: "interviewing",
      commitId: "item-1",
      ignored: false,
    },
  ],
} as const;

/**
 * What Lab stored from package 7's `RunController` for `interview`, as Product did, with the
 * turns above: an answer transcribed with no words left out of the turns and marking the
 * transcript incomplete, the usage of each response and transcription, and no Runtime version,
 * since this platform names none.
 */
const storedByPackage7 = {
  result: {
    transcriptSnapshot: {
      revision: 2,
      digest: (await createRuntimeTranscriptSnapshot(2, storedTranscript)).digest,
      turnCount: 2,
    },
    transcriptCompleteness: "incomplete",
    runtimeUsage: {
      completeness: "complete",
      observations: [
        {
          componentRole: "speech_to_speech",
          provider: "openai",
          model: "gpt-realtime-2.1",
          measure: "output_audio",
          unit: "token",
          quantity: 2,
        },
        {
          componentRole: "speech_to_speech",
          provider: "openai",
          model: "gpt-realtime-2.1",
          measure: "uncached_input_text",
          unit: "token",
          quantity: 1,
        },
        {
          componentRole: "speech_to_text",
          provider: "openai",
          model: "gpt-4o-mini-transcribe",
          measure: "input_audio",
          unit: "token",
          quantity: 10,
        },
        {
          componentRole: "speech_to_text",
          provider: "openai",
          model: "gpt-4o-mini-transcribe",
          measure: "output_text",
          unit: "token",
          quantity: 4,
        },
      ],
    },
    transcriptIncompleteReasons: [
      {
        kind: "eligible_transcript_item_failed",
        itemId: "item-2",
        role: "participant",
      },
    ],
    outcome: "completed",
    reason: "participant_stopped",
    runtimeVersion: null,
  },
  ordered: true,
  transcript: storedTranscript,
};

describe("D27 · Realtime · the host delivers to Lab's real receivers, as package 7 does", () => {
  it.each([lab])(
    "D27 · D12 · Realtime · $name stores the same result from the host as from package 7 for the same interview, with each turn's step, ids and output tokens",
    async (application) => {
      const runId = await interview("host", application, crypto.randomUUID());
      expect(await comparable("host", application, runId)).toEqual(storedByPackage7);
    },
    60_000,
  );

  it("D27 · D14 · Realtime · a host that loses its object after the write and before the send sends the same result once more, and Lab stores one", async () => {
    const variant = "host";
    const { platform, labDb } = platformOf(variant);
    const runId = await lab.start(variant, crypto.randomUUID());
    const openai = await OpenAi.connect(variant, runId);
    await post(variant, lab.mediaReady(runId), { runId });
    await expect.poll(async () => (await runtimeState(variant, runId)).phase).toBe("live");
    await expect.poll(() => openai.created.length).toBeGreaterThan(0);
    openai.reply(openai.created[0] ?? "", "msg-1", "<opening>");
    // Lab holds the opening's turn before the object is lost.
    await expect
      .poll(async () => (await runLab(labDb, getLabRun(runId)))?.transcriptTurnCount)
      .toBeGreaterThan(0);
    await (await platform.dispatchFetch(`https://runtime.test/crash/${runId}`)).text();
    const { url, body } = lab.stop(runId);
    await (await post(variant, url, body)).text();

    // The alarm the pass set wakes the object again: the attempt it lost goes once more.
    await expect
      .poll(() => runLab(labDb, getLabTerminalResult(runId)), { timeout: 20_000 })
      .not.toBeNull();
    const sent = sentResults.get(runId) ?? [];
    expect(sent.length).toBe(2);
    expect(sent[1]).toBe(sent[0]);
    // Lab keeps one result per Run: the one both attempts carried.
    expect(await runLab(labDb, getLabTerminalResult(runId))).toEqual(
      Schema.Unknown.pipe(read)(JSON.parse(sent[0] ?? "null")),
    );
  }, 60_000);

  it("D12 · Realtime · Lab's run of a Goodbye Run on the host whose closing was heard ends with the closing's turn, at the closing step and not cut", async () => {
    const variant = "host";
    const { platform } = platformOf(variant);
    const attempt = crypto.randomUUID();

    // Lab keeps the Start it was asked for under its attempt.
    const started = await post(variant, "https://lab.test/_api/runtime/runs", {
      attemptId: attempt,
      profile: "realtime-v1",
      connection: { exchangeId: attempt, input: { sdp: "v=0\r\n" } },
      selection: {
        conversation: { id: "goodbye-interview", version: 1 },
        execution: { id: "realtime", version: 1 },
      },
      agentInput: sampleGoodbyeInput(),
    });

    expect(started.status, await started.clone().text()).toBe(200);
    const runId = started.headers.get("X-Lab-Run-Id") ?? "";
    const openai = await OpenAi.connect(variant, runId);
    await post(variant, lab.mediaReady(runId), { runId });
    await expect.poll(() => openai.created.length).toBeGreaterThan(0);
    openai.call(openai.created[0] ?? "", "finish_interview");
    // The reply that called finish_interview plays to its end, then the closing (D5).
    openai.reply(openai.created[0] ?? "", "msg-opening", "<question>");
    await expect.poll(() => openai.created.length).toBe(2);
    openai.reply(openai.created[1] ?? "", "msg-closing", sampleClosingSentence);
    // The margin after the closing played ends it, then Ending hangs the call up.
    await expect
      .poll(() => providerLog.includes(`${variant}:hangup:${runId}`), { timeout: 15_000 })
      .toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    openai.close();
    await expect.poll(() => lab.result(variant, runId), { timeout: 20_000 }).not.toBeNull();

    const run = await (await platform.dispatchFetch(`https://lab.test/_api/runs/${runId}`)).json();

    const decoded = Schema.Struct({ endReason: Schema.String, transcript: transcriptSchema }).pipe(
      read,
    )(run);

    expect(decoded.endReason).toBe("agent_requested_end");
    // The voice suite's closing check reads these fields of the last turn.
    expect(decoded.transcript.turns.at(-1)).toMatchObject({
      role: "conversationAgent",
      text: sampleClosingSentence,
      step: "closing",
      cut: false,
    });
  }, 60_000);
});
