// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOpenAiLabRealtimeClient,
  type OpenAiLabRealtimeClientOptions,
} from "./openAiLabRealtimeClient";
import type { LabRunDetail } from "../data/labRunStore";
import type { LabInterviewSession } from "../interviewClient";
import type { LabRealtimeClientStartRequest } from "./labRealtimeClient";
import { RealtimeCallError, signalRealtimeCall } from "./realtimeSignaling";
import { defaultFinishToolDescription } from "../content/presets";
import type { RuntimeEnding } from "../../../../worker/shared/contracts/runtimeEnding.ts";
import { ManualClock } from "../../../browser/testing/manualClock";
import { createFetchRecorder } from "../testing/fetchRecorder";
import { sentRequest } from "../testing/sentRequest";
import {
  deferred,
  FakeBrowserMedia,
  type FakeMicrophone,
} from "../../../browser/testing/fakeBrowserMedia";

type RuntimeConfig = LabRealtimeClientStartRequest["runtimeConfig"];

const defaultRuntimeConfig: RuntimeConfig = {
  instructions: "Selected Lab prompt",
  maxDurationMs: 5 * 60 * 1000,
  interruption: "not_allowed",
  language: "en",
  realtimeSettings: {
    model: "gpt-realtime-2.1",
    reasoningEffort: "low",
    voice: "marin",
    speed: 1,
    inputNoiseReduction: "far_field",
    semanticVadEagerness: "low",
    maxOutputTokens: 700,
    truncation: "auto",
  },
};

const identity = { runId: "interview-1", startedAt: 1_700_000_000_000 };

/**
 * Runtime's `runtime.ending` for the Run, as its stream carries it: the payload in the stream's
 * envelope. A hard stop unless the test names another strategy.
 */
function ending(
  endReason: RuntimeEnding["endReason"],
  strategy: RuntimeEnding["strategy"] = "hard_stop",
) {
  const at = identity.startedAt + 60_000;
  const payload: RuntimeEnding = {
    endReason,
    source: "agent_completion",
    strategy,
    finalizationCutoffAt: at + 10_000,
    drainDeadline: at + 9_000,
  };

  return {
    event: "runtime.ending",
    observedAt: new Date(at).toISOString(),
    runId: identity.runId,
    sessionId: "rtc_provider_call",
    ...payload,
  };
}

const providerLedSelection = {
  conversation: { id: "provider-led", version: 1 },
  execution: { id: "realtime", version: 1 },
};

/** A run whose closing speaks a farewell. */
const farewellConfig: RuntimeConfig = {
  ...defaultRuntimeConfig,
  instructions: "  Selected Lab prompt  ",
  finishToolDescription: "  Finish description.  ",
  farewell: "  Thank you. Goodbye.  ",
  selection: providerLedSelection,
};

type Seam<Key extends keyof OpenAiLabRealtimeClientOptions> = NonNullable<
  OpenAiLabRealtimeClientOptions[Key]
>;

type StartInput = Parameters<Seam<"signalRealtimeCall">>[0];

type StartAnswer = Awaited<ReturnType<Seam<"signalRealtimeCall">>>;

type StartupVerdict = Awaited<ReturnType<Seam<"readLabStartup">>>;

/** Lab's answer to the page's start: the Run it allocated and OpenAI's answer to its offer. */
const started: StartAnswer = {
  runIdentity: identity,
  answerSdp: "answer-sdp",
  sessionId: "rtc_provider_call",
  sessionLocation: null,
  upstreamRequestId: null,
};

/** Lab's verdict that the Run started. */
const startupSucceeded: StartupVerdict = {
  runId: identity.runId,
  disposition: "succeeded",
  decidedAt: identity.startedAt + 1,
  reason: "readiness_confirmed",
  stopRequired: false,
};

/**
 * Lab's Worker as the page's calls reach it: it keeps every request, and answers each as Lab
 * would. A test changes an answer to play the Lab it needs; Lab keeps no Run outcome until a test
 * gives it one.
 */
class FakeLab {
  readonly starts: StartInput[] = [];
  readonly stops: Parameters<Seam<"requestRuntimeClose">>[0][] = [];
  readonly presences: Parameters<Seam<"sendRuntimePresence">>[0][] = [];
  readonly mediaReadies: Parameters<Seam<"sendRuntimeMediaReady">>[0][] = [];
  readonly outcomeReads: Parameters<Seam<"readLabOutcome">>[0][] = [];
  /** Lab's answer to the page's start. */
  answerStart: (input: StartInput) => Promise<StartAnswer> = async () => started;
  /** Lab's verdict on the Run's start. */
  answerStartup: () => Promise<StartupVerdict> = async () => startupSucceeded;
  /** The Run Lab stores, once it has one. */
  outcome: LabRunDetail | null = null;

  readonly options = {
    signalRealtimeCall: async (input) => {
      this.starts.push(input);

      return await this.answerStart(input);
    },
    readLabStartup: async () => await this.answerStartup(),
    readLabOutcome: async (request) => {
      this.outcomeReads.push(request);

      return this.outcome;
    },
    requestRuntimeClose: async (request) => {
      this.stops.push(request);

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
  } satisfies Partial<OpenAiLabRealtimeClientOptions>;
}

/** Runtime's events for the Run, as Lab's event stream delivers them to the page. */
class Source extends EventTarget {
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

function detail(
  outcome: "completed" | "failed_to_start" | "lost" | "interrupted" = "completed",
): LabRunDetail {
  const base = {
    ...identity,
    transcriptTurnCount: 0,
    transcript: { turns: [] },
  };

  const usage = { completeness: "complete", observations: [] } as const;

  if (outcome === "failed_to_start" || outcome === "lost")
    return {
      ...base,
      terminalResult: {
        runId: identity.runId,
        outcome,
        endedAt: identity.startedAt + 30_000,
        runtimeUsage: usage,
      },
    };

  const live = {
    runId: identity.runId,
    liveAt: identity.startedAt + 1000,
    endedAt: identity.startedAt + 30_000,
    transcriptSnapshot: { revision: 0, digest: `sha256:${"0".repeat(64)}`, turnCount: 0 },
    transcriptCompleteness: "complete",
    transcriptIncompleteReasons: [],
    runtimeUsage: usage,
  } as const;

  return {
    ...base,
    terminalResult:
      outcome === "completed"
        ? { ...live, outcome, reason: "participant_stopped" }
        : { ...live, outcome },
  };
}

function harness() {
  vi.useFakeTimers();
  const media = new FakeBrowserMedia();
  const lab = new FakeLab();
  const source = new Source();

  const options: OpenAiLabRealtimeClientOptions = {
    labWorkerUrl: "https://lab.test",
    devices: media.devices,
    ...lab.options,
    sidebandEventsFactory: () => source,
  };

  return {
    media,
    stream: media.microphone,
    peer: media.peer,
    lab,
    source,
    options,
    client: createOpenAiLabRealtimeClient(options),
  };
}

/** A session that is Live: its call is ready and Lab confirmed its start. */
async function live(config: RuntimeConfig = defaultRuntimeConfig) {
  const h = harness();
  const session = await h.client.start({ runtimeConfig: config });
  h.peer.ready();
  await vi.advanceTimersByTimeAsync(0);
  expect(session.getStatus().phase).toBe("live");

  return { ...h, session };
}

/** Where participation stands: its status, and whether the microphone is still capturing. */
function standing(h: ReturnType<typeof harness>, session: LabInterviewSession) {
  return {
    status: session.getStatus(),
    microphone: h.stream.track.readyState,
    audio: document.querySelector("audio") !== null,
  };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("Lab application conversation adapter", () => {
  it("keeps a farewell's closing connected past the conversation's expiry and immediately contains participant End", async () => {
    const h = harness();

    const session = await h.client.start({
      runtimeConfig: { ...farewellConfig, maxDurationMs: 1000 },
    });

    h.peer.ready();
    await vi.advanceTimersByTimeAsync(2000);
    expect(session.getStatus().phase).toBe("live");
    expect(h.stream.track.readyState).toBe("live");
    expect(h.peer.closeCount).toBe(0);
    expect(h.lab.stops).toEqual([]);
    h.source.emit("runtime.conversation_state", {
      phase: "live",
      step: "conversation",
      deadlineAt: Date.now() + 45_000,
    });
    expect(h.stream.track.readyState).toBe("live");
    expect(session.getStatus()).toMatchObject({ phase: "live", label: "conversation" });
    h.source.emit("runtime.conversation_state", {
      phase: "closing",
      farewell: true,
      deadlineAt: Date.now() + 45_000,
    });
    expect(session.getStatus()).toMatchObject({ phase: "live", label: "closing" });
    expect(h.stream.track.readyState).toBe("ended");
    expect(session.getStatus().phase).toBe("live");
    expect(h.peer.closeCount).toBe(0);
    expect(h.lab.stops).toEqual([]);
    h.source.emit("session.provider_event", { type: "output_audio_buffer.stopped" });
    expect(h.stream.track.enabled).toBe(false);
    expect(h.stream.track.readyState).toBe("ended");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.lab.presences.at(-1)?.mediaPresent).toBe(true);
    h.peer.channel.readyState = "closed";
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.lab.presences.at(-1)?.mediaPresent).toBe(false);
    const ending = session.complete("participant_stopped");
    expect(h.stream.track.readyState).toBe("ended");
    expect(h.lab.stops[0]).toMatchObject({
      runId: identity.runId,
      endReason: "participant_stopped",
    });
    h.lab.outcome = detail();
    await vi.advanceTimersByTimeAsync(500);
    await ending;
  });
  it("rejects a Conversation Lab has no input for, before requesting microphone or signaling", async () => {
    const h = harness();
    await expect(
      h.client.start({
        runtimeConfig: {
          ...defaultRuntimeConfig,
          selection: {
            conversation: { id: "unlisted-interview", version: 1 },
            execution: { id: "realtime", version: 1 },
          },
        },
      }),
    ).rejects.toThrow("conversation_selection_unavailable");
    expect(h.media.microphoneRequests).toBe(0);
    expect(h.lab.starts).toEqual([]);
  });
  it.each([
    ["blank instructions", { instructions: " " }, "blank_raw_instructions"],
    ["a blank finish description", { finishToolDescription: " " }, "blank_finish_tool_description"],
  ])("rejects %s before requesting microphone or signaling", async (_case, change, code) => {
    const h = harness();
    await expect(
      h.client.start({ runtimeConfig: { ...defaultRuntimeConfig, ...change } }),
    ).rejects.toThrow(code);
    expect(h.media.microphoneRequests).toBe(0);
    expect(h.lab.starts).toEqual([]);
  });

  it.each([
    [
      "without a farewell",
      defaultRuntimeConfig,
      {
        contract: "provider-led-input/v1",
        instructions: "Selected Lab prompt",
        finishToolDescription: defaultFinishToolDescription,
        durationMs: 300_000,
        maximumClosingDurationMs: 45_000,
      },
    ],
    [
      "with a blank farewell, which is none",
      { ...defaultRuntimeConfig, farewell: " " },
      {
        contract: "provider-led-input/v1",
        instructions: "Selected Lab prompt",
        finishToolDescription: defaultFinishToolDescription,
        durationMs: 300_000,
        maximumClosingDurationMs: 45_000,
      },
    ],
    [
      "with a farewell, sent as typed",
      farewellConfig,
      {
        contract: "provider-led-input/v1",
        instructions: "  Selected Lab prompt  ",
        finishToolDescription: "  Finish description.  ",
        durationMs: 300_000,
        maximumClosingDurationMs: 45_000,
        farewell: "  Thank you. Goodbye.  ",
      },
    ],
  ])("starts %s with the provider-led input", async (_, config, agentInput) => {
    const h = harness();

    const lab = createFetchRecorder(
      Response.json({ error: "invalid_run_start_request" }, { status: 400 }),
    );

    const client = createOpenAiLabRealtimeClient({
      ...h.options,
      signalRealtimeCall: (input) => signalRealtimeCall({ ...input, fetchImpl: lab.fetchImpl }),
    });

    await expect(client.start({ runtimeConfig: config })).rejects.toThrow(RealtimeCallError);
    expect(lab.calls).toHaveLength(1);
    expect((await sentRequest(lab.calls[0])).body).toMatchObject({
      selection: config.selection ?? providerLedSelection,
      agentInput,
    });
  });
  // Runtime's event stream outlasts the conversation, then its closing: the closing's maximum
  // duration, 45 s when the run sets none.
  it.each([
    ["a run without a farewell", defaultRuntimeConfig, 300_000 + 25_000 + 45_000],
    [
      "a run without a farewell, with its own maximum",
      { ...defaultRuntimeConfig, maximumClosingDurationMs: 20_000 },
      300_000 + 25_000 + 20_000,
    ],
    ["a run with a farewell", farewellConfig, 300_000 + 25_000 + 45_000],
    [
      "a run with a farewell, with its own maximum",
      { ...farewellConfig, maximumClosingDurationMs: 30_000 },
      300_000 + 25_000 + 30_000,
    ],
  ])(
    "waits for %s's Runtime events as long as its closing allows",
    async (_, config, durationMs) => {
      const h = harness();
      const urls: string[] = [];

      const client = createOpenAiLabRealtimeClient({
        ...h.options,
        sidebandEventsFactory: (url) => {
          urls.push(url);

          return h.source;
        },
      });

      const session = await client.start({ runtimeConfig: config });
      expect(urls.map((url) => new URL(url).searchParams.get("durationMs"))).toEqual([
        String(durationMs),
      ]);
      await session.cancel();
    },
  );
  it("does not stop the microphone on a sideband event it does not know", async () => {
    const h = harness();
    const session = await h.client.start({ runtimeConfig: defaultRuntimeConfig });
    h.peer.ready();
    h.source.emit("sideband.unknown_event");
    expect(h.stream.track.readyState).toBe("live");
    expect(h.peer.closeCount).toBe(0);
    await session.cancel();
  });
  it.each([
    ["no end reason", JSON.stringify({ ...ending("agent_requested_end"), endReason: undefined })],
    [
      "an end reason that is not text",
      JSON.stringify({ ...ending("agent_requested_end"), endReason: 42 }),
    ],
    [
      "an end reason Runtime does not have",
      JSON.stringify({ ...ending("agent_requested_end"), endReason: "played_forever" }),
    ],
    ["no strategy", JSON.stringify({ ...ending("agent_requested_end"), strategy: undefined })],
    [
      "a strategy Runtime does not have",
      JSON.stringify({ ...ending("agent_requested_end"), strategy: "play_forever" }),
    ],
    ["text that is not JSON", "not json"],
  ])("keeps participation Live through a Runtime Ending with %s", async (_, text) => {
    const h = await live();
    const before = standing(h, h.session);

    h.source.emitText("runtime.ending", text);
    expect(standing(h, h.session)).toEqual(before);
    expect(before).toMatchObject({ status: { phase: "live" }, microphone: "live", audio: true });
    await h.session.cancel();
  });
  // The Lab hard-stops its media whichever strategy Runtime names: a graceful completion's
  // playback is not left to settle.
  it.each(["hard_stop", "graceful_agent_completion"] as const)(
    "ends participation at once on a runtime.ending event naming %s",
    async (strategy) => {
      const h = await live();
      h.source.emit("runtime.ending", ending("agent_requested_end", strategy));
      expect(standing(h, h.session)).toMatchObject({
        status: { phase: "ending", label: "Thank you" },
        microphone: "ended",
        audio: false,
      });
      expect(h.lab.stops).toEqual([]);
    },
  );
  it("follows the provider events it can read, by their native name, and ignores the rest", async () => {
    const h = await live();
    // The opening is playing: the microphone stays off until its playback stops.
    expect(h.stream.track.enabled).toBe(false);

    for (const text of [JSON.stringify({ type: 42 }), JSON.stringify({}), "not json"])
      h.source.emitText("session.provider_event", text);
    expect(h.stream.track.enabled).toBe(false);
    h.source.emit("session.provider_event", {
      type: "output_audio_buffer.stopped",
      extra: { provider: true },
    });
    expect(h.stream.track.enabled).toBe(true);
    await h.session.cancel();
  });
  it.each([
    [
      "a live step",
      { phase: "live", step: "question-2", deadlineAt: 42, providerExtra: true },
      { phase: "live", step: "question-2", deadlineAt: 42 },
      "question-2",
      "live",
    ],
    [
      "a closing",
      { phase: "closing", farewell: true, deadlineAt: null, step: "closing" },
      { phase: "closing", farewell: true, deadlineAt: null },
      "closing",
      "ended",
    ],
  ])(
    "shows Runtime's accepted Conversation state for %s, without fields it does not own",
    async (_, state, conversation, label, microphone) => {
      const h = await live();
      h.source.emit("runtime.conversation_state", state);
      expect(standing(h, h.session)).toMatchObject({
        status: { phase: "live", label, conversation },
        microphone,
      });
      expect(h.session.getStatus().conversation).toEqual(conversation);
      await h.session.cancel();
    },
  );
  it.each([
    null,
    {},
    { phase: "live", step: "conversation" },
    { phase: "live", deadlineAt: 42 },
    { phase: "closing", deadlineAt: 42 },
    { phase: "ending", step: "question-2", deadlineAt: 42 },
    { phase: "live", step: 42, deadlineAt: 42 },
    { phase: "live", step: "", deadlineAt: 42 },
    { phase: "closing", farewell: "true", deadlineAt: null },
    { phase: "live", step: "question-2", deadlineAt: "42" },
    { phase: "live", step: "question-2", deadlineAt: -1 },
    { phase: "live", step: "question-2", deadlineAt: 1.5 },
    { phase: "live", step: "question-2", deadlineAt: Number.MAX_SAFE_INTEGER + 1 },
  ])("ignores a Conversation state Runtime does not send: %j", async (state) => {
    const h = await live();
    const before = standing(h, h.session);
    h.source.emitText("runtime.conversation_state", JSON.stringify(state));
    expect(standing(h, h.session)).toEqual(before);
    expect(before).toMatchObject({ status: { label: "Live" }, microphone: "live" });
    expect(before.status.conversation).toBeUndefined();
    await h.session.cancel();
  });
  it("keeps setup through native readiness and control-sent until the authoritative same-run verdict", async () => {
    const h = harness();
    const verdict = deferred<StartupVerdict>();
    h.lab.answerStartup = () => verdict.promise;
    const session = await h.client.start({ runtimeConfig: defaultRuntimeConfig });
    h.peer.ready();
    h.source.emit("session.control_sent");
    expect(session.getStatus().phase).toBe("setup");
    expect(h.stream.track.enabled).toBe(false);
    verdict.resolve(startupSucceeded);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getStatus().phase).toBe("live");
    expect(h.stream.track.enabled).toBe(false);
    h.source.emit("session.provider_event", { type: "output_audio_buffer.stopped" });
    expect(h.stream.track.enabled).toBe(true);
    expect(h.lab.mediaReadies[0]).toMatchObject({
      endpointBaseUrl: "https://lab.test",
      runId: identity.runId,
    });
    expect(h.lab.presences[0]).toMatchObject({
      endpointBaseUrl: "https://lab.test",
      runId: identity.runId,
      mediaPresent: true,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.lab.presences).toHaveLength(2);
    await session.cancel();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.lab.presences).toHaveLength(2);
  });
  it("rejects an invalid duration before microphone acquisition or Start transport", async () => {
    const h = harness();
    await expect(
      h.client.start({ runtimeConfig: { ...defaultRuntimeConfig, maxDurationMs: 0 } }),
    ).rejects.toThrow("invalid_lab_duration");
    expect(h.media.microphoneRequests).toBe(0);
    expect(h.lab.starts).toEqual([]);
    expect(h.lab.outcomeReads).toEqual([]);
  });

  it("projects incomplete canonical evidence as a transcript warning while retaining terminal identity", async () => {
    const h = harness();
    const session = await h.client.start({ runtimeConfig: defaultRuntimeConfig });
    const terminalDetail = detail();

    if (terminalDetail.terminalResult?.outcome !== "completed")
      throw new Error("Expected completed fixture");
    h.lab.outcome = {
      ...terminalDetail,
      terminalResult: {
        ...terminalDetail.terminalResult,
        transcriptCompleteness: "incomplete",
        transcriptIncompleteReasons: [{ kind: "conversation_evidence_gap" }],
      },
    };
    await vi.advanceTimersByTimeAsync(500);
    const result = await session.complete("participant_stopped");
    expect(result).toMatchObject({
      runId: identity.runId,
      endedAt: identity.startedAt + 30_000,
      endStatus: "endedWithWarning",
      terminalResult: { transcriptCompleteness: "incomplete" },
      transcriptEvidence: { warning: { reviewStatus: "warning" } },
    });
    expect(session.getStatus()).toMatchObject({ phase: "ended", endStatus: "endedWithWarning" });
  });

  it("reports a Run whose state Runtime lost as a Runtime failure, its transcript possibly incomplete", async () => {
    const h = harness();
    const session = await h.client.start({ runtimeConfig: defaultRuntimeConfig });

    const lost = {
      runId: identity.runId,
      outcome: "lost",
      endedAt: identity.startedAt + 30_000,
      runtimeUsage: { completeness: "incomplete", observations: [] },
    } as const;

    h.lab.outcome = { ...detail(), terminalResult: lost };
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getStatus()).toMatchObject({ phase: "failed", failureKind: "runtime" });
    expect(await session.complete("participant_stopped")).toMatchObject({
      runId: identity.runId,
      endedAt: identity.startedAt + 30_000,
      endStatus: "endedWithWarning",
      terminalResult: lost,
      transcriptEvidence: { warning: { reviewStatus: "warning" } },
    });
  });

  it("retains the original startup deadline when application success precedes native readiness", async () => {
    const h = harness();
    const session = await h.client.start({ runtimeConfig: defaultRuntimeConfig });
    await vi.advanceTimersByTimeAsync(35_000);
    expect(h.peer.closeCount).toBe(1);
    expect(session.getStatus().phase).toBe("ending");
    expect(h.lab.outcomeReads.at(-1)?.runId).toBe(identity.runId);
    h.peer.ready();
    expect(h.stream.track.readyState).toBe("ended");
    expect(session.getStatus().phase).toBe("ending");
  });
  it("preserves input, offer, exchange and deadline through an eligible retry", async () => {
    const h = harness();
    const failures = [new TypeError("network interrupted")];

    h.lab.answerStart = async () => {
      const failure = failures.shift();

      if (failure !== undefined) throw failure;

      return started;
    };

    const start = h.client.start({
      runtimeConfig: {
        instructions: "Selected Lab prompt",
        maxDurationMs: 480_000,
        interruption: "allowed",
        language: "fr",
        realtimeSettings: {
          model: "gpt-realtime-2.1",
          reasoningEffort: "high",
          voice: "alloy",
          speed: 1.1,
          inputNoiseReduction: "off",
          semanticVadEagerness: "low",
          maxOutputTokens: "inf",
          truncation: "disabled",
        },
      },
    });

    await vi.advanceTimersByTimeAsync(500);
    const session = await start;
    expect(h.lab.starts).toHaveLength(2);
    expect(h.lab.starts[0]).toEqual(h.lab.starts[1]);
    expect(h.lab.starts[1]).toMatchObject({
      offerSdp: "offer-sdp",
      agentInput: {
        contract: "provider-led-input/v1",
        instructions: "Selected Lab prompt",
        durationMs: 480_000,
      },
      promptProvenance: null,
      language: "fr",
      executionSettings: {
        model: "gpt-realtime-2.1",
        reasoningEffort: "high",
        voice: "alloy",
        speed: 1.1,
        inputNoiseReduction: "off",
        semanticVadEagerness: "low",
        maxOutputTokens: "inf",
        truncation: "disabled",
      },
    });
    expect(h.peer.offerCount).toBe(1);
    expect(session.handle).toEqual(identity);
  });
  it("sends no Start again once participation is disposed during the retry's backoff", async () => {
    const h = harness();
    const time = new ManualClock(identity.startedAt);
    const page = new AbortController();
    // Lab allocated the Run, but its answer was lost on the way back.
    h.lab.answerStart = async (input) => {
      input.onRunAllocated?.(identity);
      throw new TypeError("network interrupted");
    };
    const client = createOpenAiLabRealtimeClient({ ...h.options, clock: time.clock });

    const start = client.start({ runtimeConfig: defaultRuntimeConfig, signal: page.signal });
    await time.advanceAsync(0);
    expect(h.lab.starts).toHaveLength(1);
    page.abort();
    await time.advanceAsync(500);

    expect(h.lab.starts).toHaveLength(1);
    const session = await start;
    expect(session.getStatus()).toMatchObject({ phase: "ending", label: "Resolving Interview" });
    expect(h.lab.stops.map(({ endReason }) => endReason)).toEqual(["participant_disconnected"]);
    h.lab.outcome = detail("failed_to_start");
    await time.advanceAsync(500);
    expect(session.getStatus()).toMatchObject({ phase: "failed", failureKind: "setup" });
    expect(time.pending).toBe(0);
  });
  it("releases pending microphone setup immediately and rejects a late allocation-free setup", async () => {
    const h = harness();
    const microphone = deferred<FakeMicrophone>();
    h.media.grantMicrophone = () => microphone.promise;
    const controller = new AbortController();

    const start = h.client.start({
      runtimeConfig: defaultRuntimeConfig,
      signal: controller.signal,
    });

    controller.abort();
    microphone.resolve(h.stream);
    await expect(start).rejects.toMatchObject({ name: "AbortError" });
    expect(h.stream.track.readyState).toBe("ended");
    expect(h.lab.starts).toEqual([]);
    expect(document.querySelector("audio")).toBeNull();
  });
  it("does not apply a late answer after disposal and recovers the same experiment independently", async () => {
    const h = harness();
    const reply = deferred<StartAnswer>();

    h.lab.answerStart = (options) => {
      options.onRunAllocated?.(identity);

      return reply.promise;
    };

    const controller = new AbortController();

    const start = h.client.start({
      runtimeConfig: defaultRuntimeConfig,
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    reply.resolve(started);
    const session = await start;
    expect(h.peer.remoteDescriptions).toEqual([]);
    expect(h.stream.track.readyState).toBe("ended");
    h.lab.outcome = detail("failed_to_start");
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getStatus()).toMatchObject({ phase: "failed", failureKind: "setup" });
    expect((await session.complete("participant_stopped")).terminalResult).toMatchObject({
      runId: identity.runId,
      outcome: "failed_to_start",
      endedAt: identity.startedAt + 30_000,
    });
    expect(h.lab.starts).toHaveLength(1);
  });
  it.each(["failed_to_start", "lost", "interrupted"] as const)(
    "exposes %s from stored facts after application startup fails",
    async (outcome) => {
      const h = harness();

      h.lab.answerStartup = async () => ({
        runId: identity.runId,
        disposition: "failed",
        decidedAt: identity.startedAt + 1,
        reason: "runtime_failed",
        stopRequired: true,
      });

      const session = await h.client.start({ runtimeConfig: defaultRuntimeConfig });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.stream.track.readyState).toBe("ended");
      expect(session.getStatus().phase).toBe("ending");
      const stored = detail(outcome);
      h.lab.outcome = stored;
      await vi.advanceTimersByTimeAsync(500);
      const result = await session.complete("participant_stopped");
      expect(result.terminalResult).toEqual(stored.terminalResult);
    },
  );
  it("contains participant media during Runtime's Ending without claiming local cleanup is a result", async () => {
    const h = await live();
    const { session } = h;
    h.source.emit("runtime.ending", ending("agent_requested_end"));
    expect(h.stream.track.readyState).toBe("ended");
    expect(document.querySelector("audio")).toBeNull();
    const end = session.complete("participant_stopped");
    const repeated = session.complete("participant_stopped");
    expect(document.querySelector("audio")).toBeNull();
    expect(h.lab.stops).toEqual([]);
    let settled = false;
    void end.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(settled).toBe(false);
    expect(session.getStatus().phase).toBe("ending");
    expect(h.peer.closeCount).toBe(1);
    h.lab.outcome = detail();
    await vi.advanceTimersByTimeAsync(500);
    expect(await repeated).toEqual(await end);
    expect((await end).endedAt).toBe(identity.startedAt + 30_000);
    expect(session.getStatus().phase).toBe("ended");
  });
  it("cancel releases participation while same-attempt terminal recovery survives", async () => {
    const h = await live();
    const { session } = h;
    expect(await session.cancel()).toBeUndefined();
    expect(h.source.closeCount).toBe(1);
    expect(h.stream.track.readyState).toBe("ended");
    expect(session.getStatus().phase).toBe("ending");
    h.lab.outcome = detail("interrupted");
    await vi.advanceTimersByTimeAsync(500);
    expect((await session.complete("participant_stopped")).terminalResult?.outcome).toBe(
      "interrupted",
    );
  });
  it("keeps wrong-run verdicts and outcomes from authorizing live or completion, and bounds recovery", async () => {
    const h = harness();
    h.lab.answerStartup = async () => ({ ...startupSucceeded, runId: "another-run" });
    h.lab.outcome = { ...detail(), runId: "another-run" };

    const session = await h.client.start({
      runtimeConfig: { ...defaultRuntimeConfig, maxDurationMs: 1000 },
    });

    h.peer.ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getStatus().phase).toBe("setup");
    // The outcome is awaited for the conversation, 60 s and the closing's maximum, 45 s by default.
    await Promise.all([
      expect(session.complete("participant_stopped")).rejects.toThrow("lab_outcome_unresolved"),
      vi.advanceTimersByTimeAsync(1_000 + 60_000 + 45_000),
    ]);
    expect(session.getStatus()).toMatchObject({ phase: "failed", failureKind: "runtime" });
  });
  it("retains allocation on signaling errors and reads the durable failed start", async () => {
    const h = harness();

    h.lab.answerStart = () =>
      Promise.reject(
        new RealtimeCallError("Realtime call creation failed.", { runIdentity: identity }),
      );

    const session = await h.client.start({ runtimeConfig: defaultRuntimeConfig });
    expect(session.handle).toEqual(identity);
    expect(h.stream.track.readyState).toBe("ended");
    h.lab.outcome = detail("failed_to_start");
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getStatus()).toMatchObject({ phase: "failed", failureKind: "setup" });
  });
  it("does not invent a pending experiment after a definitive pre-allocation refusal", async () => {
    const h = harness();

    h.lab.answerStart = () =>
      Promise.reject(
        new RealtimeCallError("invalid request", { code: "invalid_run_start_request" }),
      );

    await expect(h.client.start({ runtimeConfig: defaultRuntimeConfig })).rejects.toThrow(
      "invalid request",
    );
    expect(h.lab.outcomeReads).toEqual([]);
    expect(h.lab.stops).toEqual([]);
    expect(h.stream.track.readyState).toBe("ended");
  });
  it("keeps participation finished while terminal evidence settles independently", async () => {
    const h = await live();
    const { session } = h;
    h.source.emit("runtime.ending", ending("agent_requested_end"));
    h.lab.outcome = detail();
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getStatus().phase).toBe("ended");
    expect(document.querySelector("audio")).toBeNull();
    h.source.emit("session.provider_event", { type: "response.done" });
    expect(session.getStatus().phase).toBe("ended");
    expect(document.querySelector("audio")).toBeNull();
    expect((await session.complete("participant_stopped")).endedAt).toBe(
      identity.startedAt + 30_000,
    );
    expect(h.lab.stops).toEqual([]);
  });
  // Starting the next Run aborts the previous participation and cancels it.
  it.each([
    { seen: "live", stored: null, stops: ["participant_disconnected"] },
    { seen: "ended", stored: detail(), stops: [] },
  ])(
    "sends Stop only for a Run it has not seen end when the page leaves it ($seen)",
    async ({ seen, stored, stops }) => {
      const h = harness();
      const page = new AbortController();

      const session = await h.client.start({
        runtimeConfig: defaultRuntimeConfig,
        signal: page.signal,
      });

      h.peer.ready();
      await vi.advanceTimersByTimeAsync(0);
      h.lab.outcome = stored;
      await vi.advanceTimersByTimeAsync(500);
      expect(session.getStatus().phase).toBe(seen);
      page.abort();
      await session.cancel("Lab view replaced.");
      await vi.advanceTimersByTimeAsync(0);
      expect(h.lab.stops.map((request) => request.endReason)).toEqual(stops);
    },
  );
  it.each([
    [
      "participant Stop",
      (session: LabInterviewSession) => void session.complete("participant_stopped"),
    ],
    [
      "Runtime Ending",
      (_session: LabInterviewSession, source: Source) =>
        source.emit("runtime.ending", ending("agent_requested_end")),
    ],
  ] as const)(
    "keeps the provider call and Runtime events open through Ending after %s until the terminal result",
    async (_, enter) => {
      const h = await live();
      const { session } = h;
      enter(session, h.source);
      expect(session.getStatus().phase).toBe("ending");
      expect(h.stream.track.readyState).toBe("ended");
      expect(document.querySelector("audio")).toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.peer.closeCount).toBe(0);
      expect(h.source.closeCount).toBe(0);
      h.source.emit("runtime.controller_completed");
      h.lab.outcome = detail();
      await vi.advanceTimersByTimeAsync(500);
      expect(session.getStatus().phase).toBe("ended");
      expect(h.peer.closeCount).toBe(1);
      expect(h.source.closeCount).toBe(1);
    },
  );
  it.each([
    [
      "delivers the Run's completion event",
      (source: Source) => source.emit("runtime.controller_completed"),
    ],
    ["ends", (source: Source) => source.dispatchEvent(new Event("error"))],
    ["stays silent for 2 s", () => vi.advanceTimersByTimeAsync(2_000)],
  ] as const)(
    "keeps queued Runtime events flowing after a polled terminal result until the stream %s",
    async (_, release) => {
      const h = await live(farewellConfig);
      const { session } = h;
      h.source.emit("runtime.conversation_state", {
        phase: "closing",
        farewell: true,
        deadlineAt: null,
      });
      h.source.emit("session.provider_event", { type: "output_audio_buffer.started" });
      // Runtime has finished, but the stream still holds the farewell's stop and Ending behind a
      // backlog.
      h.lab.outcome = detail();
      await vi.advanceTimersByTimeAsync(500);
      expect(session.getStatus()).toMatchObject({ phase: "ended", label: "Thank you" });
      const finishedStatus = session.getStatus();
      expect(h.peer.closeCount).toBe(1);
      expect(h.stream.track.readyState).toBe("ended");
      expect(document.querySelector("audio")).toBeNull();
      expect(h.source.closeCount).toBe(0);
      h.source.emit("session.provider_event", { type: "output_audio_buffer.stopped" });
      h.source.emit("runtime.ending", ending("timebox_reached"));
      h.source.emit("runtime.conversation_state", {
        phase: "closing",
        farewell: false,
        deadlineAt: null,
      });
      expect(session.getStatus()).toBe(finishedStatus);
      expect(document.querySelector("audio")).toBeNull();
      expect(h.source.closeCount).toBe(0);
      await release(h.source);
      expect(h.source.closeCount).toBe(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.source.closeCount).toBe(1);
      expect(session.getStatus()).toBe(finishedStatus);
    },
  );
});
