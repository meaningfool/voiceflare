/**
 * Lab's client for the executions whose audio travels through the Run's object over
 * `ws-media-v1`, Gemini Live first: it starts the Run through Lab with the `ws-media-v1` profile,
 * attaches the page's media WebSocket to the Run through Lab (`/_api/runtime/runs/:runId/media`),
 * reports the media ready, and follows the Run as the Realtime client does: its startup, its live
 * events, the page's presence, its Stop and its outcome. Only the media differ
 * (`wsMediaSession.ts`): the page honours `runtime.ending`'s strategy, so a graceful completion
 * lets the farewell already received finish playing, and the participant's Stop silences the page
 * at once, before the Stop request is sent.
 */
import { Option, Result, Schema } from "effect";
import { decodeRuntimeEnding } from "../../../../worker/shared/contracts/runtimeEnding.ts";
import {
  wsMediaConnectionProfile,
  type ConnectionPayload,
} from "../../../../worker/shared/contracts/runtimeConnection.ts";
import { labRunOf, startLabRun } from "../data/labApiClient";
import {
  findLabInterviewInputBuilder,
  type LabInterviewInputBuilder,
} from "../data/conversationPresets";
import { readLabOutcome, type LabRunDetail, type LabRunEndReason } from "../data/labRunStore";
import {
  createLabInterviewStatusChannel,
  labConversationLabel,
  type LabConversationState,
  type LabInterviewClient,
  type LabInterviewConfig,
  type LabInterviewEndResult,
  type LabInterviewRunIdentity,
  type LabInterviewSession,
  type LabInterviewStartRequest,
  type LabInterviewStatus,
  type LabInterviewTranscriptEvidence,
} from "../interviewClient";
import {
  buildRuntimeEventsUrl,
  deriveLabAttemptRunId,
  readLabStartup,
  RealtimeCallError,
  requestRuntimeClose,
  RUNTIME_WORKER_UNAVAILABLE_MESSAGE,
  sendRuntimeMediaReady,
  sendRuntimePresence,
} from "../realtimeClient/realtimeSignaling";
import { WsMediaSession, type WsMediaPorts } from "./wsMediaSession";

/** How long a polled terminal result waits for the Run's queued events to reach the page. */
const runtimeEventDrainBoundMs = 2_000;

export type LabWsMediaClientOptions = Readonly<{
  labWorkerUrl: string;
  /** The microphone, audio and WebSocket each Run uses: the page's own when none is given. */
  ports?: WsMediaPorts;
}>;

/** A Start Runtime or Lab refused, with the code it answered. */
export class LabStartRefused extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "LabStartRefused";
    this.code = code;
  }
}

/** A setting's value: text or a number, or, for an execution of parts, one part's settings. */
type LabExecutionSetting = string | number | Readonly<Record<string, string | number>>;

/**
 * A `ws-media-v1` client's interview: the shared config and the selected execution's settings,
 * every one, such as Gemini Live's, or Cascade's one group per part, which the Start carries as
 * they are and Runtime checks.
 */
type LabWsMediaClientConfig = LabInterviewConfig & {
  executionSettings: Readonly<Record<string, LabExecutionSetting>>;
};

export type LabWsMediaClient = LabInterviewClient<LabWsMediaClientConfig>;

/** Lab's client for `ws-media-v1` Runs. */
export function createLabWsMediaClient(options: LabWsMediaClientOptions): LabWsMediaClient {
  return {
    async start(request) {
      const attempt = new WsMediaParticipation(options, request);
      await attempt.start();

      return attempt;
    },
  };
}

/** The diagnostics a `ws-media-v1` Start's reply carries: the session the events name. */
const StartDiagnostics = Schema.Struct({ sessionId: Schema.NonEmptyString });

const decodeStartDiagnostics = Schema.decodeUnknownOption(StartDiagnostics);

/** The Run's media attachment, through Lab, as a WebSocket URL. */
function mediaUrl(labWorkerUrl: string, runId: string): string {
  const url = new URL(`/_api/runtime/runs/${encodeURIComponent(runId)}/media`, labWorkerUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.toString();
}

/** Starts a `ws-media-v1` Run through Lab: its identity and the session its events name. */
async function startWsMediaRun(
  labWorkerUrl: string,
  input: Readonly<{
    attemptId: string;
    exchangeId: string;
    signal: AbortSignal;
    config: LabWsMediaClientConfig;
    agentInput: ConnectionPayload;
    promptProvenance: LabInterviewStartRequest["promptProvenance"];
    onRunAllocated: (identity: LabInterviewRunIdentity) => void;
  }>,
): Promise<Readonly<{ identity: LabInterviewRunIdentity; sessionId: string }>> {
  const { config } = input;

  if (config.selection === undefined) throw new Error("conversation_selection_unavailable");

  const answer = await startLabRun(
    labWorkerUrl,
    {
      attemptId: input.attemptId,
      profile: wsMediaConnectionProfile,
      connection: { exchangeId: input.exchangeId },
      selection: config.selection,
      agentInput: input.agentInput,
      ...(input.promptProvenance === undefined ? {} : { promptProvenance: input.promptProvenance }),
      executionSettings: { ...config.executionSettings },
      interruption: config.interruption,
      language: config.language,
    },
    { signal: input.signal },
  );
  const identity = labRunOf(answer.headers);

  if (identity !== null) {
    if (identity.runId !== deriveLabAttemptRunId(input.attemptId))
      throw new RealtimeCallError("The Start returned another Lab experiment.", {
        code: "lab_connection_identity_mismatch",
      });
    input.onRunAllocated(identity);
  }

  if (answer.refusal !== null) {
    const { code, reason } = answer.refusal;

    if (code === "runtime_worker_unavailable")
      throw new RealtimeCallError(RUNTIME_WORKER_UNAVAILABLE_MESSAGE, {
        code,
        reason,
        runIdentity: identity,
      });

    throw new LabStartRefused(code ?? answer.refusal.text);
  }

  if (identity === null) throw new Error("The Start did not return a Lab Run ID.");
  const decoded = await answer.reply();
  const reply = Result.isSuccess(decoded) ? decoded.success : null;

  const sessionId =
    reply === null || !("formats" in reply.reply)
      ? null
      : Option.getOrNull(decodeStartDiagnostics(reply.diagnostics))?.sessionId;

  if (
    reply === null ||
    sessionId === null ||
    sessionId === undefined ||
    reply.runId !== identity.runId ||
    reply.exchangeId !== input.exchangeId
  )
    throw new RealtimeCallError("The Start returned an invalid browser reply.", {
      runIdentity: identity,
    });

  return { identity, sessionId };
}

class WsMediaParticipation implements LabInterviewSession {
  private identity: LabInterviewRunIdentity | null = null;
  private recoveryRunId: string | null = null;
  private startSubmitted = false;
  private readonly channel = createLabInterviewStatusChannel({
    phase: "setup",
    label: "Microphone Permission",
    detail: "Preparing the Interview connection.",
  });
  private readonly media: WsMediaSession;
  private readonly startup = new AbortController();
  private readonly recovery = new AbortController();
  private readonly startupDeadline: number;
  private readonly outcomeDeadline: number;
  private readonly inputBuilder: LabInterviewInputBuilder | undefined;
  private readonly attemptId = crypto.randomUUID();
  private readonly exchangeId = crypto.randomUUID();
  private readonly options: LabWsMediaClientOptions;
  private readonly request: LabInterviewStartRequest<LabWsMediaClientConfig>;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private startupBound: ReturnType<typeof setTimeout> | null = null;
  private outcomeTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  private closeRuntimeEvents: (() => void) | null = null;
  private runtimeEventsDraining = false;
  private runtimeEventsCompleted = false;
  private acceptedConversation: LabConversationState | undefined;
  private result: LabInterviewEndResult | null = null;
  private outcomePromise: Promise<LabInterviewEndResult> | null = null;
  private resolveOutcome: ((result: LabInterviewEndResult) => void) | null = null;
  private rejectOutcome: ((error: Error) => void) | null = null;
  private ending = false;
  private closingCaptureStopped = false;
  private requestedEndReason: LabRunEndReason | null = null;
  private transcriptEvidence: LabInterviewTranscriptEvidence = {
    transcript: { turns: [] },
    turnCount: 0,
  };

  constructor(
    options: LabWsMediaClientOptions,
    request: LabInterviewStartRequest<LabWsMediaClientConfig>,
  ) {
    this.options = options;
    this.request = { ...request, runtimeConfig: { ...request.runtimeConfig } };
    this.startupDeadline = Date.now() + 35_000;
    this.inputBuilder =
      request.runtimeConfig.selection === undefined
        ? undefined
        : findLabInterviewInputBuilder(request.runtimeConfig.selection);
    this.outcomeDeadline =
      Date.now() +
      request.runtimeConfig.maxDurationMs +
      60_000 +
      (request.runtimeConfig.maximumClosingDurationMs ?? 45_000);
    this.media = new WsMediaSession({
      interruption: request.runtimeConfig.interruption,
      ports: options.ports,
      onReady: () =>
        this.notify({ phase: "live", label: "Live", detail: "The live Interview is connected." }),
      onDisposed: () => this.stopParticipation(),
    });
    request.signal?.addEventListener(
      "abort",
      () => {
        this.media.dispose();

        if (this.recoveryRunId !== null)
          void this.requestEnd(this.failureEndReason()).catch(() => undefined);
      },
      { once: true },
    );

    if (request.signal?.aborted) this.media.dispose();

    if (!this.media.disposed)
      this.startupBound = setTimeout(() => {
        if (this.media.liveReady || this.ending) return;
        this.media.dispose();

        if (this.recoveryRunId !== null) {
          this.unresolved(
            "Application startup was not confirmed; the experiment outcome is still being resolved.",
          );
          void this.requestEnd("runtime_failed").catch(() => undefined);
        }
      }, 35_000);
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
      this.media.dispose();
      throw new Error("invalid_lab_duration");
    }

    try {
      if (this.inputBuilder === undefined) throw new Error("conversation_selection_unavailable");
      // Incomplete input is refused here, before media preparation requests the microphone.
      const agentInput = this.inputBuilder.build(config);
      await this.media.prepare();

      if (this.media.disposed) throw new DOMException("Participation disposed", "AbortError");
      this.startSubmitted = true;

      const started = await startWsMediaRun(this.options.labWorkerUrl, {
        attemptId: this.attemptId,
        exchangeId: this.exchangeId,
        signal: AbortSignal.any([
          this.media.signal,
          AbortSignal.timeout(Math.max(0, this.startupDeadline - Date.now())),
        ]),
        config,
        agentInput,
        promptProvenance: this.request.promptProvenance,
        onRunAllocated: (identity) => this.allocate(identity),
      });

      this.allocate(started.identity);

      if (this.media.disposed) return;
      await this.media.attach(mediaUrl(this.options.labWorkerUrl, this.handle.runId));
      this.media.setMediaReadyTransport((signal) =>
        sendRuntimeMediaReady({
          endpointBaseUrl: this.options.labWorkerUrl,
          runId: this.handle.runId,
          signal,
        }),
      );
      this.observe(started.sessionId);
      void this.pollStartup();
    } catch (error) {
      if (error instanceof RealtimeCallError && error.runIdentity !== null)
        this.allocate(error.runIdentity);
      this.media.dispose();

      // A Start Lab or Runtime refused never started: the refusal is reported as it is, and Lab's
      // own record settles the Run it allocated.
      if (error instanceof LabStartRefused) {
        this.recovery.abort();

        if (this.recoveryTimer !== null) clearTimeout(this.recoveryTimer);

        if (this.outcomeTimer !== null) clearTimeout(this.outcomeTimer);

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
    this.recoveryTimer = setTimeout(
      () => {
        this.recovery.abort();

        if (this.outcomeTimer !== null) clearTimeout(this.outcomeTimer);
        this.media.dispose();
        this.notify({
          phase: "failed",
          failureKind: "runtime",
          label: "Outcome Unresolved",
          detail: "The experiment outcome could not be confirmed within its recovery bound.",
        });
        this.rejectOutcome?.(new Error("lab_outcome_unresolved"));
      },
      Math.max(0, this.outcomeDeadline - Date.now()),
    );
    void this.pollOutcome();
  }

  private unresolved(detail: string): void {
    this.notify({ phase: "ending", label: "Resolving Interview", detail });
  }

  private async pollStartup(): Promise<void> {
    if (this.startup.signal.aborted || this.media.disposed) return;
    const remaining = this.startupDeadline - Date.now();

    if (remaining <= 0) {
      this.media.dispose();
      void this.requestEnd("runtime_failed").catch(() => undefined);
      this.unresolved(
        "Application startup was not confirmed; the experiment outcome is still being resolved.",
      );

      return;
    }

    try {
      const verdict = await readLabStartup({
        endpointBaseUrl: this.options.labWorkerUrl,
        runId: this.handle.runId,
        signal: AbortSignal.any([
          this.startup.signal,
          AbortSignal.timeout(Math.min(2_000, remaining)),
        ]),
      });

      if (this.startup.signal.aborted || this.media.disposed) return;

      if (verdict.runId !== this.handle.runId) throw new Error("lab_startup_identity_mismatch");
      this.media.setStartupDisposition(verdict.disposition);

      if (verdict.disposition === "succeeded" && this.media.liveReady) return;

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

    if (!this.media.disposed && !this.startup.signal.aborted)
      this.startupTimer = setTimeout(() => void this.pollStartup(), 500);
  }

  private async pollOutcome(): Promise<void> {
    if (this.recovery.signal.aborted || this.recoveryRunId === null) return;

    try {
      const detail = await readLabOutcome({
        endpointBaseUrl: this.options.labWorkerUrl,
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
      this.outcomeTimer = setTimeout(() => void this.pollOutcome(), 500);
  }

  private finish(detail: LabRunDetail): void {
    const terminal = detail.terminalResult;

    if (terminal === undefined || terminal.runId !== this.handle.runId)
      throw new Error("lab_terminal_identity_mismatch");
    this.recovery.abort();

    if (this.recoveryTimer !== null) clearTimeout(this.recoveryTimer);

    if (this.closeRuntimeEvents !== null && !this.runtimeEventsCompleted) {
      this.runtimeEventsDraining = true;
      setTimeout(() => this.closeRuntimeEvents?.(), runtimeEventDrainBoundMs);
    }

    this.media.dispose();
    this.transcriptEvidence = {
      transcript: detail.transcript,
      turnCount: detail.transcriptTurnCount,
      capturedAt: terminal.endedAt,
    };
    const failed = terminal.outcome !== "completed";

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
    if (this.media.disposed) return;

    const source = new EventSource(
      buildRuntimeEventsUrl(
        this.options.labWorkerUrl,
        this.handle.runId,
        sessionId,
        this.request.runtimeConfig.maxDurationMs +
          25_000 +
          (this.request.runtimeConfig.maximumClosingDurationMs ?? 45_000),
      ),
    );

    this.closeRuntimeEvents = () => {
      this.closeRuntimeEvents = null;
      source.close();
    };

    this.media.retainObservation(() => {
      if (!this.runtimeEventsDraining) this.closeRuntimeEvents?.();
    });
    source.addEventListener("runtime.controller_completed", () => {
      this.runtimeEventsCompleted = true;

      if (this.runtimeEventsDraining) this.closeRuntimeEvents?.();
    });
    source.addEventListener("error", () => {
      if (this.runtimeEventsDraining) this.closeRuntimeEvents?.();
    });
    source.addEventListener("runtime.conversation_state", (event) => {
      if (this.media.disposed || this.ending || !(event instanceof MessageEvent)) return;
      const accepted = readConversationState(event.data);

      if (accepted === null) return;
      this.acceptedConversation = accepted;

      if (accepted.phase === "closing") {
        this.closingCaptureStopped = true;
        this.media.stopMicrophone();
      }

      const status = this.channel.getStatus();

      if (status.phase === "live")
        this.notify({ ...status, label: labConversationLabel(accepted) });
    });
    source.addEventListener("runtime.ending", (event) => {
      if (this.media.disposed || this.result !== null || !(event instanceof MessageEvent)) return;

      if (typeof event.data !== "string") return;
      const ending = decodeRuntimeEnding(event.data);

      if (Option.isNone(ending)) return;
      this.beginEnding(ending.value.strategy === "graceful_agent_completion");
    });
    this.sendPresence();
    this.presenceTimer = setInterval(() => this.sendPresence(), 5_000);
  }

  private sendPresence(): void {
    if (this.media.disposed) return;
    void sendRuntimePresence({
      endpointBaseUrl: this.options.labWorkerUrl,
      runId: this.handle.runId,
      mediaPresent: this.closingCaptureStopped ? this.media.liveReady : this.media.mediaPresent,
      timeoutMs: 3_000,
    }).catch(() => undefined);
  }

  private stopParticipation(): void {
    this.startup.abort();

    if (this.startupBound !== null) clearTimeout(this.startupBound);

    if (this.startupTimer !== null) clearTimeout(this.startupTimer);

    if (this.presenceTimer !== null) clearInterval(this.presenceTimer);
  }

  /**
   * Participation ends: capture stops at once. A graceful completion lets the agent's output the
   * page already received finish playing; any other end, the participant's Stop included, silences
   * the page at once.
   */
  private beginEnding(graceful: boolean): void {
    const live = this.media.liveReady;
    this.media.beginEnding(graceful ? "graceful_agent_completion" : "hard_stop");

    if (this.ending) return;
    this.ending = true;
    this.notify({
      phase: "ending",
      label: "Thank you",
      detail: "Your participation has finished.",
    });

    if (live) this.stopParticipation();
    else this.media.dispose();
  }

  private async requestEnd(endReason: LabRunEndReason): Promise<void> {
    if (this.recoveryRunId === null || this.result !== null) return;

    if (this.requestedEndReason === endReason) return;
    this.requestedEndReason = endReason;
    await requestRuntimeClose({
      endpointBaseUrl: this.options.labWorkerUrl,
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

    // The page goes silent before the Stop request leaves (invariant 8).
    this.beginEnding(false);
    void this.requestEnd(endReason).catch(() => undefined);

    if (this.outcomePromise === null) throw new Error("lab_run_not_allocated");

    return this.outcomePromise;
  }

  async cancel(_reason?: string): Promise<void> {
    this.media.dispose();

    if (this.identity !== null && this.result === null) {
      this.unresolved(
        "Local participation stopped; the experiment outcome is still being resolved.",
      );
      void this.requestEnd("participant_disconnected").catch(() => undefined);
    }
  }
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
