// @vitest-environment happy-dom
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { readVitestAsymmetricMatcher } from "@/test/asymmetricMatcher";
import { FakeWsMedia } from "../../../browser/testing/fakeWsMedia";
import { ManualClock } from "../../../browser/testing/manualClock";
import type { RuntimeEnding } from "../../../../worker/shared/contracts/runtimeEnding.ts";
import { providerLedInputBuilder } from "../data/conversationPresets";
import type { LabRunDetail } from "../data/labRunStore";
import type { LabInterviewSession, LabInterviewStartRequest } from "../interviewClient";
import {
  deriveLabAttemptRunId,
  RealtimeCallError,
  RUNTIME_WORKER_UNAVAILABLE_MESSAGE,
} from "../realtimeClient/realtimeSignaling";
import { createFetchRecorder } from "../testing/fetchRecorder";
import { sentRequest } from "../testing/sentRequest";
import { createLabWsMediaClient, type LabWsMediaClientOptions } from "./labWsMediaClient";
import { LabStartRefused, startWsMediaRun, type LabWsMediaClientConfig } from "./wsMediaSignaling";

const labWorkerUrl = "http://lab.test";

const startedAt = 1_700_000_000_000;

/** The page's config for a Gemini Live Run: its limits and choices, its fields in its input. */
const geminiLiveConfig: LabWsMediaClientConfig = {
  maxDurationMs: 5 * 60 * 1000,
  maximumClosingDurationMs: 45_000,
  interruption: "not_allowed",
  language: "fr",
  selection: {
    conversation: { id: "provider-led", version: 1 },
    execution: { id: "gemini-live", version: 1 },
  },
  executionSettings: {
    model: "gemini-4-live",
    voice: "Kore",
    endOfSpeechSensitivity: "low",
    silenceDurationMs: 2_000,
  },
};

/** The input Lab's page builds for it, with its provider-led editor. */
const geminiLiveInput = providerLedInputBuilder.build({
  instructions: "Selected Lab prompt",
  finishToolDescription: "Finish description.",
  maxDurationMs: 5 * 60 * 1000,
});

/** The page's Start: the input it built, which the client sends as it is. */
const geminiLiveStart = { runtimeConfig: geminiLiveConfig, agentInput: geminiLiveInput };

/**
 * A Start whose input the caller pre-built, for a Conversation Lab has no editor for: its limits
 * named explicitly.
 */
const prebuiltConfig: LabWsMediaClientConfig = {
  maxDurationMs: 120_000,
  maximumClosingDurationMs: 20_000,
  interruption: "allowed",
  language: "en",
  selection: {
    conversation: { id: "example", version: 1 },
    execution: { id: "gemini-live", version: 1 },
  },
  executionSettings: geminiLiveConfig.executionSettings,
};

/** The pre-built input: opaque JSON in a format only Runtime reads. */
const prebuiltInput = {
  contract: "example-input/v1",
  durationMs: 120_000,
  steps: [{ id: "welcome", instructions: "Greet the participant." }],
};

/** The attempt and the exchange the page's Start named. */
const decodeSentStart = Schema.decodeUnknownSync(
  Schema.Struct({
    attemptId: Schema.String,
    connection: Schema.Struct({ exchangeId: Schema.String }),
  }),
);

type Seam<Key extends keyof LabWsMediaClientOptions> = NonNullable<LabWsMediaClientOptions[Key]>;

type StartInput = Parameters<Seam<"startWsMediaRun">>[0];

type StartupVerdict = Awaited<ReturnType<Seam<"readLabStartup">>>;

/** The attachment token Lab's Start answers with. */
const attachmentToken = "A".repeat(43);

/**
 * Lab's Worker as the page's calls reach it: it keeps every request, and answers each as Lab
 * would. A test changes an answer to play the Lab it needs; Lab keeps no Run outcome until a test
 * gives it one. Each Stop also keeps whether the page was already silent when it left.
 */
class FakeLab {
  readonly starts: StartInput[] = [];
  readonly stops: Readonly<{ endReason: string | null | undefined; pageSilent: boolean }>[] = [];
  readonly presences: Parameters<Seam<"sendRuntimePresence">>[0][] = [];
  readonly mediaReadies: Parameters<Seam<"sendRuntimeMediaReady">>[0][] = [];
  readonly outcomeReads: Parameters<Seam<"readLabOutcome">>[0][] = [];
  readonly eventUrls: string[] = [];
  readonly events = new RuntimeEvents();
  /** The Run Lab allocates for the page's attempt, once it started one. */
  runId = "";
  /** Lab's answer to the page's Start: the Run it allocated, and the session its events name. */
  answerStart: (input: StartInput) => ReturnType<Seam<"startWsMediaRun">> = async (input) => {
    const runIdentity = this.allocate(input);

    return { runIdentity, sessionId: "gemini-session", attachmentToken };
  };
  /** Lab's verdict on the Run's start. */
  answerStartup: () => Promise<StartupVerdict> = async () => this.verdict("succeeded");
  /** The Run Lab stores, once it has one. */
  outcome: LabRunDetail | null = null;

  private readonly media: FakeWsMedia;

  constructor(media: FakeWsMedia) {
    this.media = media;
  }

  /** Lab allocates the attempt's Run and names it to the page. */
  allocate(input: StartInput) {
    this.runId = deriveLabAttemptRunId(input.attemptId);
    const runIdentity = { runId: this.runId, startedAt };
    input.onRunAllocated(runIdentity);

    return runIdentity;
  }

  verdict(disposition: StartupVerdict["disposition"], stopRequired = false): StartupVerdict {
    return {
      runId: this.runId,
      disposition,
      decidedAt: startedAt + 1,
      reason: disposition === "failed" ? "runtime_failed" : null,
      stopRequired,
    };
  }

  readonly options = {
    startWsMediaRun: async (input) => {
      this.starts.push(input);

      return await this.answerStart(input);
    },
    readLabStartup: async () => await this.answerStartup(),
    readLabOutcome: async (request) => {
      this.outcomeReads.push(request);

      return this.outcome;
    },
    requestRuntimeClose: async (request) => {
      this.stops.push({ endReason: request.endReason, pageSilent: !this.media.audio.inPage });

      return { ok: true, status: 200, debugText: "" };
    },
    sendRuntimePresence: async (request) => {
      this.presences.push(request);

      return { ok: true, status: 200 };
    },
    sendRuntimeMediaReady: async (request) => {
      this.mediaReadies.push(request);

      return true;
    },
    sidebandEventsFactory: (url) => {
      this.eventUrls.push(url);

      return this.events;
    },
  } satisfies Partial<LabWsMediaClientOptions>;

  /** The Run Lab stores once it ended, with its terminal result. */
  detail(outcome: "completed" | "failed_to_start" = "completed"): LabRunDetail {
    const base = {
      runId: this.runId,
      startedAt,
      transcriptTurnCount: 0,
      transcript: { turns: [] },
    };
    const usage = { completeness: "complete", observations: [] } as const;

    if (outcome === "failed_to_start")
      return {
        ...base,
        terminalResult: {
          runId: this.runId,
          outcome,
          endedAt: startedAt + 30_000,
          runtimeUsage: usage,
        },
      };

    return {
      ...base,
      terminalResult: {
        runId: this.runId,
        liveAt: startedAt + 1_000,
        endedAt: startedAt + 30_000,
        transcriptSnapshot: { revision: 0, digest: `sha256:${"0".repeat(64)}`, turnCount: 0 },
        transcriptCompleteness: "complete",
        transcriptIncompleteReasons: [],
        runtimeUsage: usage,
        outcome,
        reason: "agent_requested_end",
      },
    };
  }
}

/** Runtime's events for the Run, as Lab's event stream delivers them to the page. */
class RuntimeEvents extends EventTarget {
  closeCount = 0;
  close(): void {
    this.closeCount += 1;
  }
  emit<Payload>(type: string, data?: Payload): void {
    this.emitText(type, JSON.stringify(data ?? {}));
  }
  /** An event whose text is sent as it is, read or not. */
  emitText(type: string, data: string): void {
    this.dispatchEvent(new MessageEvent(type, { data }));
  }
}

/** Runtime's `runtime.ending` for the Run, as its stream carries it. */
function ending(strategy: RuntimeEnding["strategy"], runId: string) {
  const at = startedAt + 60_000;
  const payload: RuntimeEnding = {
    endReason: "agent_requested_end",
    source: "agent_completion",
    strategy,
    finalizationCutoffAt: at + 10_000,
    drainDeadline: at + 9_000,
  };

  return {
    event: "runtime.ending",
    observedAt: new Date(at).toISOString(),
    runId,
    sessionId: "gemini-session",
    ...payload,
  };
}

/** Lab's `ws-media-v1` client on the page's media, Lab's Worker and a clock, all in memory. */
function harness() {
  const media = new FakeWsMedia();
  const lab = new FakeLab(media);
  const time = new ManualClock(startedAt);

  const options: LabWsMediaClientOptions = {
    labWorkerUrl,
    ports: media.ports,
    clock: time.clock,
    ...lab.options,
  };

  return { media, lab, time, options, client: createLabWsMediaClient(options) };
}

/** Lab's answer accepting a `ws-media-v1` Start, as its Worker sends it. */
async function acceptedStart(request: Request): Promise<Response> {
  const { attemptId, connection } = decodeSentStart(await request.json());

  return Response.json(
    {
      runId: deriveLabAttemptRunId(attemptId),
      exchangeId: connection.exchangeId,
      acceptance: "accepted",
      reply: {
        formats: {
          input: { encoding: "pcm16le", sampleRateHz: 16_000, channels: 1 },
          output: { encoding: "pcm16le", sampleRateHz: 24_000, channels: 1 },
        },
        attachmentToken,
      },
      diagnostics: { sessionId: "gemini-session" },
    },
    {
      headers: {
        "X-Lab-Run-Id": deriveLabAttemptRunId(attemptId),
        "X-Lab-Run-Started-At": String(startedAt),
      },
    },
  );
}

/** A session that is Live: its media attached and Lab confirmed its start. */
async function live(
  config: LabWsMediaClientConfig = geminiLiveConfig,
  request: Partial<LabInterviewStartRequest<LabWsMediaClientConfig>> = {},
) {
  const h = harness();
  const session = await h.client.start({
    agentInput: geminiLiveInput,
    ...request,
    runtimeConfig: config,
  });
  await h.time.advanceAsync(0);
  expect(session.getStatus().phase).toBe("live");

  return { ...h, session };
}

/** Where participation stands: its status, its microphone, and whether its playback still plays. */
function standing(h: ReturnType<typeof harness>, session: LabInterviewSession) {
  return {
    status: session.getStatus(),
    microphone: h.media.microphone.track.readyState,
    playing: h.media.audio.inPage,
  };
}

describe("Lab's ws-media-v1 client", () => {
  it("starts the Run through Lab with the ws-media-v1 profile, the input the page built and every setting, then attaches the page's media to it", async () => {
    const h = harness();
    const lab = createFetchRecorder(acceptedStart);

    const client = createLabWsMediaClient({
      ...h.options,
      startWsMediaRun: (input) => startWsMediaRun({ ...input, fetchImpl: lab.fetchImpl }),
    });

    const session = await client.start(geminiLiveStart);
    const runId = session.handle.runId;
    const sent = await sentRequest(lab.calls[0]);

    expect(sent.body).toMatchObject({
      profile: "ws-media-v1",
      selection: geminiLiveConfig.selection,
      agentInput: {
        contract: "provider-led-input/v1",
        instructions: "Selected Lab prompt",
        finishToolDescription: "Finish description.",
        durationMs: 300_000,
      },
      executionSettings: geminiLiveConfig.executionSettings,
      interruption: "not_allowed",
      language: "fr",
    });
    expect(session.handle).toEqual({ runId, startedAt });
    // The Run's attachment token travels as a subprotocol, never in the URL.
    expect(h.media.socketUrls).toEqual([`ws://lab.test/_api/runtime/runs/${runId}/media`]);
    expect(h.media.socketProtocols).toEqual([["ws-media-v1", `ws-media-token.${attachmentToken}`]]);
    const events = new URL(h.lab.eventUrls[0] ?? "");
    expect(Object.fromEntries(events.searchParams)).toEqual({
      runId,
      sessionId: "gemini-session",
      durationMs: String(300_000 + 25_000 + 45_000),
    });
    await session.cancel();
  });

  it("starts the Run from a pre-built input sent as it is, with no builder, no instructions and no prompt provenance, and follows it for its explicit limits", async () => {
    const h = harness();
    const lab = createFetchRecorder(acceptedStart);

    const client = createLabWsMediaClient({
      ...h.options,
      startWsMediaRun: (input) => startWsMediaRun({ ...input, fetchImpl: lab.fetchImpl }),
    });

    const session = await client.start({
      runtimeConfig: prebuiltConfig,
      agentInput: prebuiltInput,
    });
    const sent = await sentRequest(lab.calls[0]);

    const anyText = readVitestAsymmetricMatcher(expect.any(String));
    // Exactly the Start's fields: the input as it was built, and no prompt provenance.
    expect(sent.body).toEqual({
      attemptId: anyText,
      profile: "ws-media-v1",
      connection: { exchangeId: anyText },
      selection: prebuiltConfig.selection,
      agentInput: prebuiltInput,
      executionSettings: prebuiltConfig.executionSettings,
      interruption: "allowed",
      language: "en",
    });
    // Runtime's events are awaited for the explicit duration and closing, not a builder's.
    const events = new URL(h.lab.eventUrls[0] ?? "");
    expect(events.searchParams.get("durationMs")).toBe(String(120_000 + 25_000 + 20_000));
    await session.cancel();
  });

  it("copies a pre-built input once, so that the caller's later change never reaches the Start", async () => {
    const h = harness();
    const agentInput = structuredClone(prebuiltInput);
    const started = h.client.start({ runtimeConfig: prebuiltConfig, agentInput });

    agentInput.contract = "changed-input/v1";
    const session = await started;

    expect(h.lab.starts.map((start) => start.agentInput)).toEqual([prebuiltInput]);
    await session.cancel();
  });

  it("sends a pre-built null input as it is, building none from the config", async () => {
    const h = harness();
    const session = await h.client.start({ runtimeConfig: geminiLiveConfig, agentInput: null });

    expect(h.lab.starts.map((start) => start.agentInput)).toEqual([null]);
    await session.cancel();
  });

  it("gives up on a pre-built input's outcome at the recovery bound its explicit limits set", async () => {
    const h = harness();
    const session = await h.client.start({
      runtimeConfig: prebuiltConfig,
      agentInput: prebuiltInput,
    });
    await h.time.advanceAsync(0);
    expect(session.getStatus().phase).toBe("live");
    const result = session.complete("participant_stopped");

    // The conversation, 60 s, and the explicit closing's maximum.
    await h.time.advanceAsync(120_000 + 60_000 + 20_000 - 1);
    expect(session.getStatus().phase).toBe("ending");
    await Promise.all([
      expect(result).rejects.toThrow("lab_outcome_unresolved"),
      h.time.advanceAsync(1),
    ]);
    expect(session.getStatus()).toMatchObject({ phase: "failed", failureKind: "runtime" });
  });

  it("goes live once its media is attached and Lab confirms the start, reporting its media ready and its presence every 5 s", async () => {
    const h = await live();

    expect(h.lab.mediaReadies.map(({ runId }) => runId)).toEqual([h.lab.runId]);
    expect(h.media.microphone.track.enabled).toBe(true);
    expect(h.lab.presences.map(({ mediaPresent }) => mediaPresent)).toEqual([true]);
    await h.time.advanceAsync(10_000);
    expect(h.lab.presences).toHaveLength(3);
    await h.session.cancel();
    await h.time.advanceAsync(10_000);
    expect(h.lab.presences).toHaveLength(3);
    expect(h.lab.stops).toEqual([{ endReason: "participant_disconnected", pageSilent: true }]);
  });

  it("keeps setup until Lab confirms the start, though its media is attached", async () => {
    const h = harness();
    h.lab.answerStartup = async () => h.lab.verdict("pending");
    const session = await h.client.start(geminiLiveStart);

    await h.time.advanceAsync(2_000);
    expect(session.getStatus().phase).toBe("setup");
    expect(h.media.microphone.track.enabled).toBe(false);
    h.lab.answerStartup = async () => h.lab.verdict("succeeded");
    await h.time.advanceAsync(500);
    expect(session.getStatus().phase).toBe("live");
    expect(h.media.microphone.track.enabled).toBe(true);
    await session.cancel();
  });

  it.each([
    [
      // The client builds no input of its own: Lab's page builds it with its editor.
      "a Start with no input, though Lab has an editor for its Conversation",
      { runtimeConfig: geminiLiveConfig },
      "conversation_selection_unavailable",
    ],
    [
      "a Start with no input for a Conversation Lab has no editor for",
      { runtimeConfig: prebuiltConfig },
      "conversation_selection_unavailable",
    ],
    [
      "an invalid duration",
      { ...geminiLiveStart, runtimeConfig: { ...geminiLiveConfig, maxDurationMs: 0 } },
      "invalid_lab_duration",
    ],
  ])("rejects %s before requesting the microphone or starting", async (_, start, code) => {
    const h = harness();

    await expect(h.client.start(start)).rejects.toThrow(code);
    expect(h.media.microphoneRequests).toBe(0);
    expect(h.lab.starts).toEqual([]);
    expect(h.lab.outcomeReads).toEqual([]);
  });

  it("reports a Start Lab refused as it is, and leaves Lab's record to settle the Run it allocated", async () => {
    const h = harness();

    h.lab.answerStart = async (input) => {
      h.lab.allocate(input);
      throw new LabStartRefused("unsupported_language");
    };

    await expect(h.client.start(geminiLiveStart)).rejects.toMatchObject({
      name: "LabStartRefused",
      code: "unsupported_language",
    });
    const reads = h.lab.outcomeReads.length;
    await h.time.advanceAsync(60_000);

    expect(h.media.microphone.track.readyState).toBe("ended");
    expect(h.media.attachment.readyState).toBe(0);
    expect(h.lab.stops).toEqual([]);
    expect(h.lab.outcomeReads).toHaveLength(reads);
    expect(h.time.pending).toBe(0);
  });

  it("sends no Stop for a Start Lab refused when the page later leaves", async () => {
    const h = harness();
    const page = new AbortController();

    h.lab.answerStart = async (input) => {
      h.lab.allocate(input);
      throw new LabStartRefused("unsupported_language");
    };

    await expect(h.client.start({ ...geminiLiveStart, signal: page.signal })).rejects.toMatchObject(
      { name: "LabStartRefused" },
    );
    page.abort();
    await h.time.advanceAsync(60_000);

    expect(h.lab.stops).toEqual([]);
  });

  it("recovers the Run Lab allocated when Runtime's Worker was unavailable, and reads its failed start", async () => {
    const h = harness();

    h.lab.answerStart = async (input) => {
      const runIdentity = h.lab.allocate(input);
      throw new RealtimeCallError(RUNTIME_WORKER_UNAVAILABLE_MESSAGE, {
        code: "runtime_worker_unavailable",
        runIdentity,
      });
    };

    const session = await h.client.start(geminiLiveStart);

    expect(session.handle.runId).toBe(h.lab.runId);
    expect(session.getStatus()).toMatchObject({ phase: "ending", label: "Resolving Interview" });
    expect(h.media.microphone.track.readyState).toBe("ended");
    await h.time.advanceAsync(0);
    expect(h.lab.stops).toEqual([{ endReason: "runtime_failed", pageSilent: true }]);
    h.lab.outcome = h.lab.detail("failed_to_start");
    await h.time.advanceAsync(500);
    expect(session.getStatus()).toMatchObject({ phase: "failed", failureKind: "setup" });
    expect((await session.complete("participant_stopped")).terminalResult?.outcome).toBe(
      "failed_to_start",
    );
  });

  it("silences the page before the participant's Stop leaves, then reads the Run's outcome", async () => {
    const h = await live();

    h.media.attachment.control({ type: "output.started", outputId: "reply-1" });
    h.media.attachment.audio(1);
    const result = h.session.complete("participant_stopped");

    expect(standing(h, h.session)).toMatchObject({
      status: { phase: "ending", label: "Thank you" },
      microphone: "ended",
      playing: false,
    });
    expect(h.media.audio.played.map(({ stopped }) => stopped)).toEqual([true]);
    expect(h.lab.stops).toEqual([{ endReason: "participant_stopped", pageSilent: true }]);
    h.lab.outcome = h.lab.detail();
    await h.time.advanceAsync(500);
    expect((await result).endedAt).toBe(startedAt + 30_000);
    expect(h.session.getStatus()).toMatchObject({ phase: "ended", endStatus: "ended" });
    expect(h.media.attachment.closed).toEqual({ code: 1000, reason: "participation_ended" });
  });

  it("lets a graceful completion's farewell play out, and silences it at once when the participant then stops", async () => {
    const h = await live();

    h.media.attachment.control({ type: "output.started", outputId: "closing" });
    h.media.attachment.audio(1);
    h.media.attachment.control({ type: "output.ended", outputId: "closing", chunkCount: 1 });
    h.lab.events.emit("runtime.ending", ending("graceful_agent_completion", h.lab.runId));

    expect(standing(h, h.session)).toMatchObject({
      status: { phase: "ending", label: "Thank you" },
      microphone: "ended",
      playing: true,
    });
    expect(h.media.audio.played.map(({ stopped }) => stopped)).toEqual([false]);
    void h.session.complete("participant_stopped");

    expect(h.media.audio.inPage).toBe(false);
    expect(h.media.audio.played.map(({ stopped }) => stopped)).toEqual([true]);
    // Runtime's Ending already ends the Run: the page sends no Stop of its own.
    await h.time.advanceAsync(0);
    expect(h.lab.stops).toEqual([]);
  });

  it("lets the farewell play out when the attachment's media.ending and close come before Runtime's Ending", async () => {
    const h = await live();

    h.media.attachment.control({ type: "output.started", outputId: "closing" });
    h.media.attachment.audio(1);
    h.media.attachment.control({ type: "output.ended", outputId: "closing", chunkCount: 1 });
    h.media.attachment.control({ type: "media.ending", strategy: "graceful_agent_completion" });
    h.media.attachment.dropped();
    h.lab.events.emit("runtime.ending", ending("graceful_agent_completion", h.lab.runId));

    expect(standing(h, h.session)).toMatchObject({
      status: { phase: "ending", label: "Thank you" },
      microphone: "ended",
      playing: true,
    });
    expect(h.media.audio.played.map(({ stopped }) => stopped)).toEqual([false]);
  });

  it("does not end a Live Run at the startup bound while its farewell plays ahead of Runtime's Ending", async () => {
    const h = await live();

    await h.time.advanceAsync(30_000);
    h.media.attachment.control({ type: "output.started", outputId: "closing" });
    h.media.attachment.audio(1);
    h.media.attachment.control({ type: "output.ended", outputId: "closing", chunkCount: 1 });
    h.media.attachment.control({ type: "media.ending", strategy: "graceful_agent_completion" });
    h.media.attachment.dropped();
    await h.time.advanceAsync(5_000);

    expect(h.media.audio.played.map(({ stopped }) => stopped)).toEqual([false]);
    expect(h.media.audio.inPage).toBe(true);
    expect(h.lab.stops).toEqual([]);
  });

  it("silences the page at once on an Ending that names a hard stop", async () => {
    const h = await live();

    h.media.attachment.control({ type: "output.started", outputId: "reply-1" });
    h.media.attachment.audio(1);
    h.lab.events.emit("runtime.ending", ending("hard_stop", h.lab.runId));

    expect(standing(h, h.session)).toMatchObject({
      status: { phase: "ending" },
      microphone: "ended",
      playing: false,
    });
  });

  it.each([
    [
      "no strategy",
      (runId: string) => JSON.stringify({ ...ending("hard_stop", runId), strategy: undefined }),
    ],
    [
      "a strategy Runtime does not have",
      (runId: string) =>
        JSON.stringify({ ...ending("hard_stop", runId), strategy: "play_forever" }),
    ],
    ["text that is not JSON", () => "not json"],
  ])("keeps participation Live through a Runtime Ending with %s", async (_, text) => {
    const h = await live();
    const before = standing(h, h.session);

    h.lab.events.emitText("runtime.ending", text(h.lab.runId));
    expect(standing(h, h.session)).toEqual(before);
    expect(before).toMatchObject({ status: { phase: "live" }, microphone: "live", playing: true });
    await h.session.cancel();
  });

  it("stops the microphone for the closing, and reports the media present while its attachment lasts", async () => {
    const h = await live();

    h.lab.events.emit("runtime.conversation_state", {
      phase: "closing",
      farewell: true,
      deadlineAt: null,
    });
    expect(standing(h, h.session)).toMatchObject({
      status: { phase: "live", label: "closing" },
      microphone: "ended",
    });
    await h.time.advanceAsync(5_000);
    expect(h.lab.presences.at(-1)?.mediaPresent).toBe(true);
    h.media.attachment.dropped();
    await h.time.advanceAsync(5_000);
    expect(h.lab.presences.at(-1)?.mediaPresent).toBe(false);
  });

  it("ends a Run whose start Lab never confirms at the 35 s startup bound", async () => {
    const h = harness();
    h.lab.answerStartup = async () => h.lab.verdict("pending");
    const session = await h.client.start(geminiLiveStart);

    await h.time.advanceAsync(34_999);
    expect(session.getStatus().phase).toBe("setup");
    expect(h.lab.stops).toEqual([]);
    await h.time.advanceAsync(1);
    expect(standing(h, session)).toMatchObject({
      status: { phase: "ending", label: "Resolving Interview" },
      microphone: "ended",
    });
    expect(h.media.attachment.closed).toEqual({ code: 1000, reason: "participation_ended" });
    expect(h.lab.stops).toEqual([{ endReason: "runtime_failed", pageSilent: true }]);
  });

  it("asks Runtime to stop a Run whose application start failed, and reads its outcome", async () => {
    const h = harness();
    h.lab.answerStartup = async () => h.lab.verdict("failed", true);
    const session = await h.client.start(geminiLiveStart);

    await h.time.advanceAsync(0);
    expect(session.getStatus()).toMatchObject({ phase: "ending", label: "Resolving Interview" });
    expect(h.lab.stops).toEqual([{ endReason: "runtime_failed", pageSilent: true }]);
    h.lab.outcome = h.lab.detail("failed_to_start");
    await h.time.advanceAsync(500);
    expect(session.getStatus()).toMatchObject({ phase: "failed", failureKind: "setup" });
  });

  it("gives up on an outcome Lab never stores at its recovery bound", async () => {
    const h = await live({ ...geminiLiveConfig, maxDurationMs: 1_000 });
    const result = h.session.complete("participant_stopped");

    // The outcome is awaited for the conversation, 60 s and the closing's maximum, 45 s by default.
    await h.time.advanceAsync(1_000 + 60_000 + 45_000 - 1);
    expect(h.session.getStatus().phase).toBe("ending");
    await Promise.all([
      expect(result).rejects.toThrow("lab_outcome_unresolved"),
      h.time.advanceAsync(1),
    ]);
    expect(h.session.getStatus()).toMatchObject({ phase: "failed", failureKind: "runtime" });
  });

  it("keeps Runtime's events flowing for 2 s after a polled terminal result, then closes them", async () => {
    const h = await live();

    h.lab.outcome = h.lab.detail();
    await h.time.advanceAsync(500);
    expect(h.session.getStatus().phase).toBe("ended");
    expect(h.lab.events.closeCount).toBe(0);
    await h.time.advanceAsync(1_999);
    expect(h.lab.events.closeCount).toBe(0);
    await h.time.advanceAsync(1);
    expect(h.lab.events.closeCount).toBe(1);
  });

  it.each([
    ["leaves for the next Run", undefined, "participant_disconnected"],
    ["is stopped by the participant", "participant_stopped", "participant_stopped"],
  ])("sends Stop when the page %s", async (_, reason, endReason) => {
    const page = new AbortController();
    const h = await live(geminiLiveConfig, { signal: page.signal });

    page.abort(reason);
    await h.time.advanceAsync(0);
    expect(h.lab.stops).toEqual([{ endReason, pageSilent: true }]);
    expect(h.media.microphone.track.readyState).toBe("ended");
  });

  it("drives every timer on its clock, leaving none once the Run's outcome is known", async () => {
    const h = await live();

    h.lab.outcome = h.lab.detail();
    await h.time.advanceAsync(500);
    h.lab.events.emit("runtime.controller_completed");

    expect(h.session.getStatus().phase).toBe("ended");
    expect(h.lab.events.closeCount).toBe(1);
    expect(h.time.pending).toBe(0);
  });
});
