import { Effect, Match, Option, Result, Schema } from "effect";
import {
  providerLedRealtimeSelection,
  type ConversationSelection,
} from "../../../../worker/shared/contracts/conversationSelection.ts";
import type { LabRunStop } from "../../../../worker/shared/contracts/labApi.ts";
import type { LabInterviewInput } from "../data/conversationPresets";
import type { InterviewPromptProvenance } from "../data/interviewPrompt";
import {
  callLab,
  labApiUrls,
  labRunOf,
  runLab,
  startLabRun,
  type LabCallError,
} from "../data/labApiClient";
import type { LabRealtimeSettings } from "./labRealtimeSettings";
import type {
  LabInterruption,
  LabLanguage,
  LabReasoningEffort,
  LabInterviewRunIdentity,
} from "../interviewClient";

export type RealtimeCallSignal = {
  runIdentity: LabInterviewRunIdentity;
  answerSdp: string;
  sessionId: string;
  sessionLocation: string | null;
  upstreamRequestId: string | null;
};

export type RealtimeHangupResult = {
  ok: boolean;
  status: number | null;
  debugText: string;
  code?: string | null;
  completion?: {
    endedAt?: number;
    endReason?: string;
    completionReviewStatus?: "clean" | "warning";
    completionStatus?: string;
    completionDebugText?: string;
    transcriptTurnCount?: number;
  } | null;
};

export type RuntimePresenceResult = {
  ok: boolean;
  status: number | null;
  code?: string | null;
};

/** An optional field Runtime's completion may carry; one that does not match is left out. */
const lenient = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

/**
 * Runtime's completion in its answer to a Stop, which the page reads tolerantly: Runtime reports
 * it as it stands (worker/shared/contracts/runStop.ts), and the page keeps each field it can use.
 */
const RuntimeCompletion = Schema.Struct({
  endedAt: lenient(Schema.Finite),
  endReason: lenient(Schema.String),
  completionReviewStatus: lenient(Schema.Literals(["clean", "warning"])),
  completionStatus: lenient(Schema.String),
  completionDebugText: lenient(Schema.String),
  transcriptTurnCount: lenient(Schema.Finite),
  warnings: lenient(
    Schema.Array(
      Schema.NullOr(Schema.String).pipe(Schema.catchDecoding(() => Effect.succeedSome(null))),
    ),
  ),
  transcriptSnapshot: lenient(Schema.Struct({ turnCount: lenient(Schema.Finite) })),
});

const decodeRuntimeCompletion = Schema.decodeUnknownOption(RuntimeCompletion);

const LabRunIdentity = Schema.Struct({ runId: Schema.NonEmptyString, startedAt: Schema.Int });

const decodeLabRunIdentity = Schema.decodeUnknownOption(LabRunIdentity);

export const RUNTIME_WORKER_UNAVAILABLE_MESSAGE =
  "Runtime Worker is not connected through RUNTIME_WORKER. Start the Runtime Worker first, restart the Lab Worker, then verify /_api/runtime/health returns ok.";

export class RealtimeCallError extends Error {
  readonly code: string | null;
  readonly reason: string | null;
  readonly runIdentity: LabInterviewRunIdentity | null;

  constructor(
    message: string,
    options: {
      code?: string | null;
      reason?: string | null;
      runIdentity?: LabInterviewRunIdentity | null;
    } = {},
  ) {
    super(message);
    this.name = "RealtimeCallError";
    this.code = options.code ?? null;
    this.reason = options.reason ?? null;
    this.runIdentity = Option.getOrNull(decodeLabRunIdentity(options.runIdentity));
  }
}

export type SignalRealtimeCallOptions = {
  attemptId?: string;
  exchangeId?: string;
  deadlineAt?: number;
  signal?: AbortSignal;
  onRunAllocated?: (identity: LabInterviewRunIdentity) => void;
  endpointBaseUrl: string;
  offerSdp: string;
  /** The selected Conversation's interview input, built by its Lab builder. */
  agentInput: LabInterviewInput;
  selection?: ConversationSelection | undefined;
  reasoningEffort?: LabReasoningEffort | null;
  promptProvenance?: InterviewPromptProvenance | null;
  executionSettings?: LabRealtimeSettings | undefined;
  interruption?: LabInterruption | undefined;
  language?: LabLanguage | undefined;
  fetchImpl?: typeof fetch;
};

type RealtimeCallJsonPayload = {
  attemptId?: string;
  profile: string;
  connection: { exchangeId: string; input: { sdp: string } };
  selection: ConversationSelection;
  agentInput: LabInterviewInput;
  reasoningEffort?: LabReasoningEffort;
  promptProvenance?: InterviewPromptProvenance;
  executionSettings?: LabRealtimeSettings;
  interruption?: LabInterruption;
  language?: LabLanguage;
};

export const LAB_RUN_ID_HEADER = "X-Lab-Run-Id";
export const LAB_RUN_STARTED_AT_HEADER = "X-Lab-Run-Started-At";

/** The URL of a Run's live events, which the page opens as an `EventSource`. */
export function buildRuntimeEventsUrl(
  endpointBaseUrl: string,
  runId: string,
  sessionId: string,
  durationMs: number,
): string {
  if (endpointBaseUrl.length === 0) {
    throw new Error("Set VITE_LAB_WORKER_URL before opening sideband control.");
  }

  if (!Number.isFinite(durationMs) || !Number.isInteger(durationMs) || durationMs <= 0) {
    throw new Error("Realtime sideband duration must be a positive finite integer.");
  }

  const url = new URL(labApiUrls(endpointBaseUrl).runtime.events());
  url.searchParams.set("runId", runId);
  url.searchParams.set("sessionId", sessionId);
  url.searchParams.set("durationMs", String(durationMs));

  return url.toString();
}

export function getProviderCallId(sessionLocation: string | null): string | null {
  if (sessionLocation === null) {
    return null;
  }

  const locationPath = sessionLocation.split("?")[0] ?? "";
  const candidate = locationPath.split("/").filter(Boolean).at(-1) ?? "";

  return /^rtc_[A-Za-z0-9_-]+$/.test(candidate) ? candidate : null;
}

export async function signalRealtimeCall({
  endpointBaseUrl,
  offerSdp,
  attemptId,
  exchangeId = crypto.randomUUID(),
  deadlineAt,
  signal,
  onRunAllocated,
  agentInput,
  selection = providerLedRealtimeSelection,
  reasoningEffort = null,
  promptProvenance = null,
  executionSettings,
  interruption,
  language,
  fetchImpl,
}: SignalRealtimeCallOptions): Promise<RealtimeCallSignal> {
  signal?.throwIfAborted();

  if (deadlineAt !== undefined && deadlineAt <= Date.now()) {
    throw new DOMException("Lab startup deadline expired.", "TimeoutError");
  }

  if (endpointBaseUrl.length === 0) {
    throw new Error("Set VITE_LAB_WORKER_URL before starting a live Interview.");
  }

  const payload: RealtimeCallJsonPayload = {
    selection,
    agentInput,
    profile: "realtime-v1",
    connection: { exchangeId, input: { sdp: offerSdp } },
  };

  if (attemptId !== undefined) payload.attemptId = attemptId;

  if (reasoningEffort !== null) payload.reasoningEffort = reasoningEffort;

  if (promptProvenance !== null) payload.promptProvenance = promptProvenance;

  if (executionSettings !== undefined) payload.executionSettings = executionSettings;

  if (interruption !== undefined) payload.interruption = interruption;

  if (language !== undefined) payload.language = language;

  const callSignal =
    deadlineAt === undefined
      ? signal
      : AbortSignal.any([
          ...(signal === undefined ? [] : [signal]),
          AbortSignal.timeout(Math.max(0, deadlineAt - Date.now())),
        ]);

  const answer = await startLabRun(endpointBaseUrl, payload, { fetchImpl, signal: callSignal });
  const runIdentity = labRunOf(answer.headers);

  if (
    attemptId !== undefined &&
    runIdentity !== null &&
    runIdentity.runId !== deriveLabAttemptRunId(attemptId)
  ) {
    throw new RealtimeCallError("Realtime connection returned another Lab experiment.", {
      code: "lab_connection_identity_mismatch",
    });
  }

  if (runIdentity !== null) onRunAllocated?.(runIdentity);

  if (answer.refusal !== null) {
    const refusal = answer.refusal;

    if (refusal.code === "runtime_worker_unavailable") {
      throw new RealtimeCallError(RUNTIME_WORKER_UNAVAILABLE_MESSAGE, {
        code: refusal.code,
        reason: refusal.reason,
        runIdentity,
      });
    }

    throw new RealtimeCallError(
      refusal.text.length > 0 ? refusal.text : "Realtime call creation failed.",
      { code: refusal.code, runIdentity },
    );
  }

  if (runIdentity === null) {
    throw new Error("Realtime call creation did not return a Lab Run ID.");
  }

  const decoded = await answer.reply();

  if (Result.isFailure(decoded) && decoded.failure === "unreadable")
    throw new RealtimeCallError("Realtime connection reply could not be read.", { runIdentity });

  const reply = Result.isSuccess(decoded) ? decoded.success : null;

  if (
    reply === null ||
    !("diagnostics" in reply) ||
    reply.runId !== runIdentity.runId ||
    reply.exchangeId !== exchangeId
  ) {
    throw new RealtimeCallError("Realtime connection returned an invalid browser reply.", {
      runIdentity,
    });
  }

  return {
    runIdentity,
    answerSdp: reply.reply.sdp,
    sessionId: reply.diagnostics.sessionId,
    sessionLocation: reply.diagnostics.sessionLocation ?? null,
    upstreamRequestId: reply.diagnostics.upstreamRequestId ?? null,
  };
}

type RequestRuntimeCloseOptions = {
  endpointBaseUrl: string;
  runId: string;
  timeoutMs: number;
  endReason?: string | null;
  microphoneStoppedAt?: number | null;
  finalTurnFlush?: {
    status: "sidebandClosed" | "timedOut" | "sidebandUnavailable";
    inputCommitSent?: boolean;
    completionReviewStatus?: "clean" | "warning";
    debugText?: string;
  } | null;
  fetchImpl?: typeof fetch;
};

type Mutable<Value> = { -readonly [Field in keyof Value]: Value[Field] };

export async function requestRuntimeClose({
  endpointBaseUrl,
  runId,
  timeoutMs,
  endReason = null,
  microphoneStoppedAt = null,
  finalTurnFlush = null,
  fetchImpl,
}: RequestRuntimeCloseOptions): Promise<RealtimeHangupResult> {
  if (endpointBaseUrl.length === 0) {
    return {
      ok: false,
      status: null,
      code: "runtime_close_failed",
      debugText:
        "Runtime close request failed: Set VITE_LAB_WORKER_URL before ending a live Interview.",
    };
  }

  const payload: Mutable<typeof LabRunStop.Type> = {};

  if (endReason !== null) payload.endReason = endReason;

  if (microphoneStoppedAt !== null) payload.microphoneStoppedAt = microphoneStoppedAt;

  if (finalTurnFlush !== null) payload.finalTurnFlush = finalTurnFlush;

  const close = callLab(endpointBaseUrl, (lab) =>
    lab.runtime.stopRun({
      params: { runId },
      payload,
      responseMode: "decoded-and-response",
    }),
  ).pipe(
    Effect.map(([answer, response]): RealtimeHangupResult => ({
      ok: true,
      status: response.status,
      debugText: `Requested controller close for ${runId}.`,
      completion: answer.completion === undefined ? null : readRuntimeCompletion(answer.completion),
    })),
    Effect.timeoutOption(timeoutMs),
    Effect.map(
      Option.getOrElse((): RealtimeHangupResult => ({
        ok: false,
        status: null,
        code: "runtime_close_timeout",
        debugText: `Runtime close timed out after ${timeoutMs}ms.`,
      })),
    ),
    Effect.catch((error) => Effect.succeed(closeFailure(error))),
  );

  return await runLab(close, { fetchImpl });
}

const closeFailure = (error: LabCallError): RealtimeHangupResult =>
  Match.value(error).pipe(
    Match.tagsExhaustive({
      LabRefusal: (refused): RealtimeHangupResult => {
        const detail = refused.code ?? refused.text.trim();

        return {
          ok: false,
          status: refused.status,
          code: refused.code,
          debugText:
            detail.length > 0
              ? `Runtime close returned ${refused.status} (${detail}).`
              : `Runtime close returned ${refused.status}.`,
        };
      },
      LabInvalidAnswer: (): RealtimeHangupResult => ({
        ok: false,
        status: null,
        code: "runtime_close_invalid_answer",
        debugText: "Runtime close returned an answer Lab's API does not declare.",
      }),
      LabUnreachable: ({ cause }): RealtimeHangupResult => ({
        ok: false,
        status: null,
        code: "runtime_close_failed",
        debugText: `Runtime close request failed: ${describeError(
          cause instanceof Error || typeof cause === "string" ? cause : undefined,
        )}.`,
      }),
    }),
  );

type SendRuntimePresenceOptions = {
  endpointBaseUrl: string;
  runId: string;
  mediaPresent: boolean;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
};

export async function sendRuntimePresence({
  endpointBaseUrl,
  runId,
  mediaPresent,
  timeoutMs,
  fetchImpl,
}: SendRuntimePresenceOptions): Promise<RuntimePresenceResult> {
  if (endpointBaseUrl.length === 0)
    return { ok: false, status: null, code: "runtime_presence_failed" };

  const presence = callLab(endpointBaseUrl, (lab) =>
    lab.runtime.reportPresence({
      query: { runId },
      payload: { mediaPresent },
      responseMode: "decoded-and-response",
    }),
  ).pipe(
    Effect.map(([, response]): RuntimePresenceResult => ({ ok: true, status: response.status })),
    Effect.timeoutOption(timeoutMs),
    Effect.map(
      Option.getOrElse((): RuntimePresenceResult => ({
        ok: false,
        status: null,
        code: "runtime_presence_timeout",
      })),
    ),
    Effect.catchTag("LabRefusal", (refused) =>
      Effect.succeed<RuntimePresenceResult>({
        ok: false,
        status: refused.status,
        code: refused.code,
      }),
    ),
    Effect.orElseSucceed((): RuntimePresenceResult => ({
      ok: false,
      status: null,
      code: "runtime_presence_failed",
    })),
  );

  return await runLab(presence, { fetchImpl });
}

/**
 * Runtime's completion as the page keeps it, from Runtime's answer to a Stop: each field the page
 * can use, a warning status when Runtime reported warnings, and none when it is not a completion.
 */
export function readRuntimeCompletion(
  value: unknown,
): NonNullable<RealtimeHangupResult["completion"]> | null {
  const completion = Option.getOrNull(decodeRuntimeCompletion(value));

  if (completion === null) return null;

  const warnings =
    completion.warnings?.filter((warning): warning is string => warning !== null) ?? [];

  const result: NonNullable<RealtimeHangupResult["completion"]> = {
    completionReviewStatus:
      completion.completionReviewStatus === "warning" || warnings.length > 0 ? "warning" : "clean",
  };

  if (completion.endedAt !== undefined) {
    result.endedAt = completion.endedAt;
  }

  if (completion.endReason !== undefined) {
    result.endReason = completion.endReason;
  }

  if (completion.completionStatus !== undefined) {
    result.completionStatus = completion.completionStatus;
  }

  if (completion.completionDebugText !== undefined) {
    result.completionDebugText = completion.completionDebugText;
  }

  if (completion.transcriptTurnCount !== undefined) {
    result.transcriptTurnCount = completion.transcriptTurnCount;
  } else if (completion.transcriptSnapshot?.turnCount !== undefined) {
    result.transcriptTurnCount = completion.transcriptSnapshot.turnCount;
  }

  if (result.completionDebugText === undefined && warnings.length > 0) {
    result.completionDebugText = `Runtime Controller completed with warning(s): ${warnings.join(", ")}.`;
  }

  return result;
}

function describeError(error: Error | string | undefined): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.length > 0) {
    return error;
  }

  return "request failed";
}

/** Reports that the page's media is ready: true only when Lab acknowledged it. */
export async function sendRuntimeMediaReady({
  endpointBaseUrl,
  runId,
  signal,
  fetchImpl,
}: {
  endpointBaseUrl: string;
  runId: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const ready = callLab(endpointBaseUrl, (lab) =>
    lab.runtime.reportMediaReady({ params: { runId }, payload: {} }),
  ).pipe(
    Effect.as(true),
    Effect.timeoutOption(2_000),
    Effect.map(Option.getOrElse(() => false)),
    Effect.orElseSucceed(() => false),
  );

  return await runLab(ready, { fetchImpl, signal });
}

const AttemptId = Schema.String.check(Schema.isUUID());

const decodeAttemptId = Schema.decodeUnknownSync(AttemptId);

export function deriveLabAttemptRunId(attemptId: string): string {
  return `lab_${decodeAttemptId(attemptId)}`;
}
