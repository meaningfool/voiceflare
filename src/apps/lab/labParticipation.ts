/**
 * Lab's participation in one Run, whichever execution carries its media: the loop the Realtime
 * client (`realtimeClient/openAiLabRealtimeClient.ts`) and the `ws-media-v1` client
 * (`wsMediaClient/labWsMediaClient.ts`) share. It allocates the Run through the execution's Start,
 * polls Lab for the startup verdict and the outcome, observes Runtime's events over Lab's event
 * stream, keeps the page's presence with a heartbeat every 5 s, coordinates the Ending, and
 * recovers the outcome of a Run whose participation stopped, within the recovery bound.
 *
 * Only the media differ: each execution opens its own browser session, prepares it, sends its
 * Start and connects its media to the started Run (`LabRunMedia`). Every Lab call goes through
 * the client's transport and every timer through its clock (`LabParticipationSeams`), so a test
 * drives the loop with neither a network nor the page's timers.
 */
import { Option, Schema } from "effect";
import {
  decodeRuntimeEnding,
  type RuntimeEndingStrategy,
} from "../../../worker/shared/contracts/runtimeEnding.ts";
import { browserClock, withClockTimeout, type BrowserClock } from "../../browser/browserClock";
import type { LabInterviewInput, LabInterviewInputBuilder } from "./data/conversationPresets";
import { readLabOutcome, type LabRunDetail, type LabRunEndReason } from "./data/labRunStore";
import {
  createLabInterviewStatusChannel,
  labConversationLabel,
  type LabConversationState,
  type LabInterviewConfig,
  type LabInterviewEndResult,
  type LabInterviewRunIdentity,
  type LabOpaqueAgentInput,
  type LabInterviewSession,
  type LabInterviewStartRequest,
  type LabInterviewStatus,
  type LabInterviewTranscriptEvidence,
} from "./interviewClient";
import {
  buildRuntimeEventsUrl,
  deriveLabAttemptRunId,
  readLabStartup,
  RealtimeCallError,
  requestRuntimeClose,
  sendRuntimeMediaReady,
  sendRuntimePresence,
} from "./realtimeClient/realtimeSignaling";

/** How long a polled terminal result waits for the Run's queued events to reach the page. */
const runtimeEventDrainBoundMs = 2_000;

/** How long the page waits for the Run to start, from the Start, and how often it asks Lab. */
const startupBoundMs = 35_000;
const pollIntervalMs = 500;

/** How often the page tells Runtime, through Lab, whether its media is still present. */
const presenceIntervalMs = 5_000;

/** Runtime's events for the Run, as Lab's event stream delivers them to the page. */
type LabRuntimeEvents = {
  addEventListener: (type: string, listener: EventListener) => void;
  close: () => void;
};

/**
 * What a Lab client calls Lab's Worker through, and the clock its timers run on: the page's own
 * for each one a client does not give.
 */
export type LabParticipationSeams = {
  sidebandEventsFactory?: (url: string) => LabRuntimeEvents;
  requestRuntimeClose?: typeof requestRuntimeClose;
  sendRuntimePresence?: typeof sendRuntimePresence;
  sendRuntimeMediaReady?: typeof sendRuntimeMediaReady;
  readLabStartup?: typeof readLabStartup;
  readLabOutcome?: typeof readLabOutcome;
  clock?: BrowserClock;
};

/** The page's media session for one Run, as participation drives it, whichever it is. */
type LabParticipationMedia = Readonly<{
  disposed: boolean;
  signal: AbortSignal;
  liveReady: boolean;
  mediaPresent: boolean;
  setMediaReadyTransport: (send: (signal: AbortSignal) => Promise<boolean>) => void;
  setStartupDisposition: (disposition: "pending" | "succeeded" | "failed") => void;
  retainObservation: (dispose: () => void) => void;
  stopMicrophone: () => void;
  beginEnding: (strategy: RuntimeEndingStrategy) => void;
  dispose: () => void;
}>;

/** What participation hands an execution's Start: the attempt, its input and its deadline. */
type LabRunStart<
  Config extends LabInterviewConfig,
  AgentInput extends LabOpaqueAgentInput,
> = Readonly<{
  /** The Start's settings, as the participant chose them, copied once. */
  config: Config;
  /**
   * The Start's input: the one the request carried, pre-built and opaque, copied once, or else
   * the one the selected Conversation's builder made from `config`.
   */
  agentInput: LabInterviewInput | AgentInput;
  attemptId: string;
  exchangeId: string;
  /** When the page stops waiting for the Run to start, on participation's clock. */
  deadlineAt: number;
  /** Aborts when participation is disposed. */
  signal: AbortSignal;
  promptProvenance: LabInterviewStartRequest["promptProvenance"];
  /** Lab named the Run it allocated, before its answer is read. */
  onRunAllocated: (identity: LabInterviewRunIdentity) => void;
}>;

/** A Run Lab started: its identity, the session its events name, and its media's connection. */
type LabStartedRun = Readonly<{
  runIdentity: LabInterviewRunIdentity;
  sessionId: string;
  /** Connects the page's media to the Run, as its Start answered. */
  connect: () => Promise<void>;
}>;

/** One execution's media for a Run: its session, how it prepares, starts and connects. */
type LabRunMedia<
  Config extends LabInterviewConfig,
  AgentInput extends LabOpaqueAgentInput,
> = Readonly<{
  session: LabParticipationMedia;
  /** Prepares the page's media; the Start that follows goes through Lab once it resolves. */
  prepare: () => Promise<(start: LabRunStart<Config, AgentInput>) => Promise<LabStartedRun>>;
  /** Listens to the Runtime events only this execution reads. */
  observe?: (events: LabRuntimeEvents) => void;
}>;

/**
 * One execution's part of Lab's participation, and the pre-built input its Start takes, if any
 * (`AgentInput`): none for Realtime, whose Start keeps its builder's typed input.
 */
export type LabExecutionParticipation<
  Config extends LabInterviewConfig,
  AgentInput extends LabOpaqueAgentInput = never,
> = Readonly<{
  /** The live status's detail. */
  liveDetail: string;
  /**
   * The selected Conversation's input builder, for a client that builds its Start's input from
   * its config, Realtime's; none for one whose Starts carry their input pre-built, as
   * `ws-media-v1`'s do.
   */
  inputBuilder: LabInterviewInputBuilder | undefined;
  /** Opens the Run's media, which tells participation when it is live and when it is disposed. */
  openMedia: (
    events: Readonly<{ onReady: () => void; onDisposed: () => void }>,
  ) => LabRunMedia<Config, AgentInput>;
  /**
   * Whether a failed Start is a refusal the page reports as it is: the Run never started, and
   * Lab's own record settles any Run it allocated.
   */
  refused: (error: unknown, allocated: boolean) => boolean;
  /** How the page's playback ends for the strategy Runtime's Ending names. */
  endingStrategy: (announced: RuntimeEndingStrategy) => RuntimeEndingStrategy;
}>;

/** Starts participation in a Run: it resolves once the Run's media is connected, or recovering. */
export async function startLabParticipation<
  Config extends LabInterviewConfig,
  AgentInput extends LabOpaqueAgentInput = never,
>(
  labWorkerUrl: string,
  seams: LabParticipationSeams,
  execution: LabExecutionParticipation<Config, AgentInput>,
  request: LabInterviewStartRequest<Config, AgentInput>,
): Promise<LabInterviewSession> {
  const participation = new LabParticipation(labWorkerUrl, seams, execution, request);
  await participation.start();

  return participation;
}

class LabParticipation<
  Config extends LabInterviewConfig,
  AgentInput extends LabOpaqueAgentInput,
> implements LabInterviewSession {
  private identity: LabInterviewRunIdentity | null = null;
  private recoveryRunId: string | null = null;
  private startSubmitted = false;
  private readonly channel = createLabInterviewStatusChannel({
    phase: "setup",
    label: "Microphone Permission",
    detail: "Preparing the Interview connection.",
  });
  private readonly media: LabRunMedia<Config, AgentInput>;
  private readonly startup = new AbortController();
  private readonly recovery = new AbortController();
  private readonly startupDeadline: number;
  private readonly outcomeDeadline: number;
  private readonly attemptId = crypto.randomUUID();
  private readonly exchangeId = crypto.randomUUID();
  private readonly clock: BrowserClock;
  private readonly labWorkerUrl: string;
  private readonly seams: LabParticipationSeams;
  private readonly execution: LabExecutionParticipation<Config, AgentInput>;
  private readonly request: LabInterviewStartRequest<Config, AgentInput>;
  private cancelRecoveryBound: (() => void) | null = null;
  private cancelStartupPoll: (() => void) | null = null;
  private cancelStartupBound: (() => void) | null = null;
  private cancelOutcomePoll: (() => void) | null = null;
  private cancelPresence: (() => void) | null = null;
  private cancelEventsDrain: (() => void) | null = null;
  private closeRuntimeEvents: (() => void) | null = null;
  private runtimeEventsDraining = false;
  private runtimeEventsCompleted = false;
  private acceptedConversation: LabConversationState | undefined;
  private result: LabInterviewEndResult | null = null;
  private outcomePromise: Promise<LabInterviewEndResult> | null = null;
  private resolveOutcome: ((result: LabInterviewEndResult) => void) | null = null;
  private rejectOutcome: ((error: Error) => void) | null = null;
  /** Whether participation is ending: Runtime announced its Ending, or the participant stopped. */
  private ending = false;
  /**
   * Whether the Run's media went Live here. It stays true once set, though the media's own Ending,
   * such as `media.ending` on the attachment ahead of Runtime's, makes the media no longer Live.
   */
  private reachedLive = false;
  private closingCaptureStopped = false;
  private requestedEndReason: LabRunEndReason | null = null;
  private transcriptEvidence: LabInterviewTranscriptEvidence = {
    transcript: { turns: [] },
    turnCount: 0,
  };

  constructor(
    labWorkerUrl: string,
    seams: LabParticipationSeams,
    execution: LabExecutionParticipation<Config, AgentInput>,
    request: LabInterviewStartRequest<Config, AgentInput>,
  ) {
    this.labWorkerUrl = labWorkerUrl;
    this.seams = seams;
    this.execution = execution;
    this.request = {
      ...request,
      runtimeConfig: structuredClone(request.runtimeConfig),
      ...(request.agentInput === undefined
        ? {}
        : { agentInput: structuredClone(request.agentInput) }),
      ...(request.promptProvenance === undefined
        ? {}
        : { promptProvenance: { ...request.promptProvenance } }),
    };
    this.clock = seams.clock ?? browserClock;
    this.startupDeadline = this.clock.now() + startupBoundMs;
    // Every Conversation's closing follows the conversation, up to its maximum duration.
    this.outcomeDeadline =
      this.clock.now() +
      request.runtimeConfig.maxDurationMs +
      60_000 +
      (request.runtimeConfig.maximumClosingDurationMs ?? 45_000);
    this.media = execution.openMedia({
      onReady: () => {
        this.reachedLive = true;
        // The startup bound ends a Run that never went Live, never one that did.
        this.cancelStartupBound?.();
        this.notify({ phase: "live", label: "Live", detail: this.execution.liveDetail });
      },
      onDisposed: () => this.stopParticipation(),
    });
    request.signal?.addEventListener(
      "abort",
      () => {
        this.session.dispose();

        if (this.recoveryRunId !== null)
          void this.requestEnd(this.failureEndReason()).catch(() => undefined);
      },
      { once: true },
    );

    if (request.signal?.aborted) this.session.dispose();

    if (!this.session.disposed)
      this.cancelStartupBound = this.clock.after(startupBoundMs, () => {
        if (this.reachedLive || this.ending) return;
        this.session.dispose();

        if (this.recoveryRunId !== null) {
          this.unresolved(
            "Application startup was not confirmed; the experiment outcome is still being resolved.",
          );
          void this.requestEnd("runtime_failed").catch(() => undefined);
        }
      });
  }

  private get session(): LabParticipationMedia {
    return this.media.session;
  }

  get handle(): LabInterviewRunIdentity {
    if (this.identity === null) throw new Error("lab_run_not_allocated");

    return this.identity;
  }

  getStatus(): LabInterviewStatus {
    return this.channel.getStatus();
  }

  subscribe(listener: (status: LabInterviewStatus) => void): () => void {
    return this.channel.subscribe(listener);
  }

  getTranscriptEvidence(): LabInterviewTranscriptEvidence {
    return this.transcriptEvidence;
  }

  private notify(status: LabInterviewStatus): void {
    const projected =
      this.acceptedConversation === undefined
        ? status
        : { ...status, conversation: this.acceptedConversation };

    this.channel.notify(projected);
    this.request.onStatus?.(projected);
  }

  async start(): Promise<void> {
    const config = structuredClone(this.request.runtimeConfig);

    if (!Number.isSafeInteger(config.maxDurationMs) || config.maxDurationMs <= 0) {
      this.session.dispose();
      throw new Error("invalid_lab_duration");
    }

    try {
      // A pre-built input goes as it is, and Runtime checks it; else the selected Conversation's
      // builder makes it, refusing incomplete fields here, before media preparation requests the
      // microphone.
      // JSON's `null` is an input too: only an absent one is built.
      const agentInput =
        this.request.agentInput === undefined ? this.buildInput(config) : this.request.agentInput;
      const startRun = await this.media.prepare();

      if (this.session.disposed) throw new DOMException("Participation disposed", "AbortError");
      this.startSubmitted = true;

      const started = await startRun({
        config,
        agentInput,
        attemptId: this.attemptId,
        exchangeId: this.exchangeId,
        deadlineAt: this.startupDeadline,
        signal: this.session.signal,
        promptProvenance: this.request.promptProvenance,
        onRunAllocated: (identity) => this.allocate(identity),
      });

      this.allocate(started.runIdentity);

      if (this.session.disposed) return;
      this.session.setMediaReadyTransport((signal) =>
        (this.seams.sendRuntimeMediaReady ?? sendRuntimeMediaReady)({
          endpointBaseUrl: this.labWorkerUrl,
          runId: this.handle.runId,
          signal,
        }),
      );
      await started.connect();
      this.observe(started.sessionId);
      void this.pollStartup();
    } catch (error) {
      if (error instanceof RealtimeCallError && error.runIdentity !== null)
        this.allocate(error.runIdentity);
      this.session.dispose();

      // A Start Lab or Runtime refused never started: the refusal is reported as it is, and Lab's
      // own record settles any Run it allocated. The page recovers no Run for it, so no later Stop,
      // such as the page leaving, names it.
      if (this.execution.refused(error, this.identity !== null)) {
        this.recoveryRunId = null;
        this.recovery.abort();
        this.cancelRecoveryBound?.();
        this.cancelOutcomePoll?.();

        throw error;
      }

      if (this.identity === null && this.startSubmitted) {
        this.beginRecovery(deriveLabAttemptRunId(this.attemptId));
        this.unresolved(
          "Local participation stopped; the experiment outcome is still being resolved.",
        );
        void this.requestEnd(this.failureEndReason()).catch(() => undefined);
        await this.outcomePromise;

        return;
      }

      if (this.identity !== null) {
        this.unresolved(
          "Local participation stopped; the experiment outcome is still being resolved.",
        );
        void this.requestEnd(this.failureEndReason()).catch(() => undefined);

        return;
      }

      throw error;
    }
  }

  /** The selected Conversation's input, as its builder makes it from the Start's config. */
  private buildInput(config: Config): LabInterviewInput {
    if (this.execution.inputBuilder === undefined)
      throw new Error("conversation_selection_unavailable");

    return this.execution.inputBuilder.build(config);
  }

  private allocate(identity: LabInterviewRunIdentity): void {
    if (this.identity !== null) {
      if (this.identity.runId !== identity.runId || this.identity.startedAt !== identity.startedAt)
        throw new Error("lab_attempt_identity_mismatch");

      return;
    }

    this.identity = identity;
    this.request.onRunAllocated?.(identity);
    this.beginRecovery(identity.runId);
  }

  private beginRecovery(runId: string): void {
    if (this.recoveryRunId !== null) {
      if (this.recoveryRunId !== runId) throw new Error("lab_attempt_identity_mismatch");

      return;
    }

    this.recoveryRunId = runId;
    this.outcomePromise = new Promise((resolve, reject) => {
      this.resolveOutcome = resolve;
      this.rejectOutcome = reject;
    });
    void this.outcomePromise.catch(() => undefined);
    // Recovery belongs to the application and survives disposal of participation.
    this.cancelRecoveryBound = this.clock.after(
      Math.max(0, this.outcomeDeadline - this.clock.now()),
      () => {
        this.recovery.abort();
        this.cancelOutcomePoll?.();
        this.session.dispose();
        this.notify({
          phase: "failed",
          failureKind: "runtime",
          label: "Outcome Unresolved",
          detail: "The experiment outcome could not be confirmed within its recovery bound.",
        });
        this.rejectOutcome?.(new Error("lab_outcome_unresolved"));
      },
    );
    void this.pollOutcome();
  }

  private unresolved(detail: string): void {
    this.notify({ phase: "ending", label: "Resolving Interview", detail });
  }

  private async pollStartup(): Promise<void> {
    if (this.startup.signal.aborted || this.session.disposed) return;
    const remaining = this.startupDeadline - this.clock.now();

    if (remaining <= 0) {
      this.session.dispose();
      void this.requestEnd("runtime_failed").catch(() => undefined);
      this.unresolved(
        "Application startup was not confirmed; the experiment outcome is still being resolved.",
      );

      return;
    }

    try {
      const runId = this.handle.runId;
      const verdict = await withClockTimeout(
        this.clock,
        Math.min(2_000, remaining),
        this.startup.signal,
        (signal) =>
          (this.seams.readLabStartup ?? readLabStartup)({
            endpointBaseUrl: this.labWorkerUrl,
            runId,
            signal,
          }),
      );

      if (this.startup.signal.aborted || this.session.disposed) return;

      if (verdict.runId !== this.handle.runId) throw new Error("lab_startup_identity_mismatch");
      this.session.setStartupDisposition(verdict.disposition);

      if (verdict.disposition === "succeeded" && this.session.liveReady) return;

      if (verdict.disposition === "failed") {
        this.unresolved(
          "Application startup failed; the experiment outcome is still being resolved.",
        );

        if (verdict.stopRequired) void this.requestEnd("runtime_failed").catch(() => undefined);

        return;
      }
    } catch {
      /* Lost reads retry only the original attempt and deadline. */
    }

    if (!this.session.disposed && !this.startup.signal.aborted)
      this.cancelStartupPoll = this.clock.after(pollIntervalMs, () => void this.pollStartup());
  }

  private async pollOutcome(): Promise<void> {
    if (this.recovery.signal.aborted || this.recoveryRunId === null) return;

    try {
      const detail = await (this.seams.readLabOutcome ?? readLabOutcome)({
        endpointBaseUrl: this.labWorkerUrl,
        runId: this.recoveryRunId,
        timeoutMs: 2_000,
        signal: this.recovery.signal,
      });

      if (this.recovery.signal.aborted) return;

      if (detail !== null && this.identity === null && detail.runId === this.recoveryRunId)
        this.allocate({ runId: detail.runId, startedAt: detail.startedAt });

      if (
        detail !== null &&
        (detail.runId !== this.handle.runId || detail.startedAt !== this.handle.startedAt)
      )
        throw new Error("lab_outcome_identity_mismatch");

      if (detail?.terminalResult !== undefined) {
        this.finish(detail);

        return;
      }
    } catch {
      /* Delivery and reads may lose acknowledgement; never replace the Run. */
    }

    if (!this.recovery.signal.aborted)
      this.cancelOutcomePoll = this.clock.after(pollIntervalMs, () => void this.pollOutcome());
  }

  private finish(detail: LabRunDetail): void {
    const terminal = detail.terminalResult;

    if (terminal === undefined || terminal.runId !== this.handle.runId)
      throw new Error("lab_terminal_identity_mismatch");
    this.recovery.abort();
    this.cancelRecoveryBound?.();

    // Polling can learn the result while the stream still queues this Run's earlier events, such
    // as the farewell's playback stop. Media stops now; the stream stays open until it delivers the
    // Run's completion event, ends, or the bound passes.
    if (this.closeRuntimeEvents !== null && !this.runtimeEventsCompleted) {
      this.runtimeEventsDraining = true;
      this.cancelEventsDrain = this.clock.after(runtimeEventDrainBoundMs, () =>
        this.closeRuntimeEvents?.(),
      );
    }

    this.session.dispose();
    this.transcriptEvidence = {
      transcript: detail.transcript,
      turnCount: detail.transcriptTurnCount,
      capturedAt: terminal.endedAt,
    };
    const failed = terminal.outcome !== "completed";

    // A Run whose state Runtime lost after its call: the transcript Lab holds may be partial.
    const warning =
      terminal.outcome === "lost" ||
      (terminal.outcome !== "failed_to_start" && terminal.transcriptCompleteness !== "complete");

    const endStatus = warning ? "endedWithWarning" : "ended";

    if (warning)
      this.transcriptEvidence.warning = {
        reviewStatus: "warning",
        summary: "Transcript may be incomplete or degraded.",
      };
    this.result = {
      runId: this.handle.runId,
      endedAt: terminal.endedAt,
      endStatus,
      transcriptEvidence: this.transcriptEvidence,
      terminalResult: terminal,
    };

    if (failed)
      this.notify({
        phase: "failed",
        failureKind: terminal.outcome === "failed_to_start" ? "setup" : "runtime",
        label: "Interview Failed",
        detail: "The experiment records contain the authoritative Runtime outcome.",
      });
    else {
      const status: LabInterviewStatus = {
        phase: "ended",
        label: "Thank you",
        detail: warning
          ? "The Interview ended, but the Transcript may be incomplete or degraded."
          : "The Interview ended and Transcript evidence is ready.",
        endStatus,
      };

      if (this.transcriptEvidence.warning !== undefined)
        status.transcriptWarning = this.transcriptEvidence.warning;
      this.notify(status);
    }

    this.resolveOutcome?.(this.result);
  }

  private observe(sessionId: string): void {
    if (this.session.disposed) return;

    const source = (this.seams.sidebandEventsFactory ?? ((url) => new EventSource(url)))(
      buildRuntimeEventsUrl(
        this.labWorkerUrl,
        this.handle.runId,
        sessionId,
        this.request.runtimeConfig.maxDurationMs +
          25_000 +
          (this.request.runtimeConfig.maximumClosingDurationMs ?? 45_000),
      ),
    );

    this.closeRuntimeEvents = () => {
      this.closeRuntimeEvents = null;
      this.cancelEventsDrain?.();
      source.close();
    };

    this.session.retainObservation(() => {
      if (!this.runtimeEventsDraining) this.closeRuntimeEvents?.();
    });
    // The stream belongs to this Run, so its completion event follows every earlier event.
    source.addEventListener("runtime.controller_completed", () => {
      this.runtimeEventsCompleted = true;

      if (this.runtimeEventsDraining) this.closeRuntimeEvents?.();
    });
    // Runtime ends the stream after the terminal record; do not let EventSource reconnect.
    source.addEventListener("error", () => {
      if (this.runtimeEventsDraining) this.closeRuntimeEvents?.();
    });
    this.media.observe?.(source);
    source.addEventListener("runtime.conversation_state", (event) => {
      if (this.session.disposed || this.ending || !(event instanceof MessageEvent)) return;
      // Invalid state facts cannot grant media permission.
      const accepted = readConversationState(event.data);

      if (accepted === null) return;
      this.acceptedConversation = accepted;

      if (accepted.phase === "closing") {
        this.closingCaptureStopped = true;
        this.session.stopMicrophone();
      }

      const status = this.channel.getStatus();

      if (status.phase === "live")
        this.notify({ ...status, label: labConversationLabel(accepted) });
    });
    source.addEventListener("runtime.ending", (event) => {
      if (this.session.disposed || this.result !== null) return;
      const announced = readEndingStrategy(event);

      if (announced !== null) this.beginEnding(this.execution.endingStrategy(announced));
    });
    this.sendPresence();
    this.schedulePresence();
  }

  /** The next heartbeat, 5 s from now, while participation lasts. */
  private schedulePresence(): void {
    if (this.startup.signal.aborted) return;
    this.cancelPresence = this.clock.after(presenceIntervalMs, () => {
      this.sendPresence();
      this.schedulePresence();
    });
  }

  private sendPresence(): void {
    if (this.session.disposed) return;
    void (this.seams.sendRuntimePresence ?? sendRuntimePresence)({
      endpointBaseUrl: this.labWorkerUrl,
      runId: this.handle.runId,
      mediaPresent: this.closingCaptureStopped ? this.session.liveReady : this.session.mediaPresent,
      timeoutMs: 3_000,
    }).catch(() => undefined);
  }

  private stopParticipation(): void {
    this.startup.abort();
    this.cancelStartupBound?.();
    this.cancelStartupPoll?.();
    this.cancelPresence?.();
  }

  /**
   * Participation ends: capture stops at once, and the playback ends as the strategy says. A later
   * hard stop, such as the participant's Stop during a graceful completion, still silences the page
   * at once. Ending from Live stops capture and playback only: the media's connection and Runtime's
   * events stay open so final input can settle, until the terminal result or the bounded cleanup
   * releases them. Ending before Live has no input to settle and stops startup at once. Whether
   * the Run went Live is participation's own record: the media's Ending can come first, as
   * `media.ending` and the attachment's close before `runtime.ending`, and a media no longer Live
   * then must not be disposed, which would cut a graceful farewell.
   */
  private beginEnding(strategy: RuntimeEndingStrategy): void {
    const live = this.reachedLive;
    this.session.beginEnding(strategy);

    if (this.ending) return;
    this.ending = true;
    this.notify({
      phase: "ending",
      label: "Thank you",
      detail: "Your participation has finished.",
    });

    if (live) this.stopParticipation();
    else this.session.dispose();
  }

  private async requestEnd(endReason: LabRunEndReason): Promise<void> {
    // A Run this page has seen end needs no Stop, as when the page leaves it for the next Run.
    if (this.recoveryRunId === null || this.result !== null) return;

    if (this.requestedEndReason === endReason) return;
    this.requestedEndReason = endReason;
    await (this.seams.requestRuntimeClose ?? requestRuntimeClose)({
      endpointBaseUrl: this.labWorkerUrl,
      runId: this.recoveryRunId,
      timeoutMs: 4_000,
      endReason,
    });
  }

  private failureEndReason(): LabRunEndReason {
    if (this.request.signal?.reason === "participant_stopped") return "participant_stopped";

    return this.request.signal?.aborted ? "participant_disconnected" : "runtime_failed";
  }

  async complete(endReason: LabRunEndReason): Promise<LabInterviewEndResult> {
    if (this.result !== null) return this.result;
    // An Ending Runtime announced already ends the Run: the page needs no Stop of its own.
    const stopRequired = !this.ending;

    // The page goes silent before the Stop request leaves (invariant 8).
    this.beginEnding("hard_stop");

    if (stopRequired) void this.requestEnd(endReason).catch(() => undefined);

    if (this.outcomePromise === null) throw new Error("lab_run_not_allocated");

    return this.outcomePromise;
  }

  async cancel(_reason?: string): Promise<void> {
    this.session.dispose();

    if (this.identity !== null && this.result === null) {
      this.unresolved(
        "Local participation stopped; the experiment outcome is still being resolved.",
      );
      void this.requestEnd("participant_disconnected").catch(() => undefined);
    }
  }
}

/** The strategy a `runtime.ending` event names, as Runtime sends it; none when it does not decode. */
function readEndingStrategy(event: Event): RuntimeEndingStrategy | null {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return null;

  return Option.getOrNull(Option.map(decodeRuntimeEnding(event.data), ({ strategy }) => strategy));
}

const DeadlineAt = Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

/** Runtime's accepted Conversation state: its live step or its closing, with any countdown. */
const ConversationState = Schema.Union([
  Schema.Struct({
    phase: Schema.Literal("live"),
    step: Schema.NonEmptyString,
    deadlineAt: DeadlineAt,
  }),
  Schema.Struct({
    phase: Schema.Literal("closing"),
    farewell: Schema.Boolean,
    deadlineAt: DeadlineAt,
  }),
]);

const decodeConversationState = Schema.decodeUnknownOption(
  Schema.fromJsonString(ConversationState),
);

/** A `runtime.conversation_state` event's data, decoded; none when it does not decode. */
function readConversationState(data: unknown): LabConversationState | null {
  return Option.getOrNull(decodeConversationState(data));
}
