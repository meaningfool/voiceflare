/**
 * The host's outward vocabulary: the Run as its browser events, controller state and completion
 * describe it. The live events take the core's own names (#1230, decided with the user on
 * 2026-11-23): the Run's phase as the Lifecycle names it (D23), and while live the design's own
 * step label (`interviewing`, `question-1`, …). The closing is the phase `closing`, saying
 * whether it speaks a farewell; its outputs are filed under the step label `closing` (D28), which
 * the browser is not told. Lab and the attendee page stop the microphone when the closing starts.
 * Runtime's records name where the interview stands the same way (#1257, `conversationPosition`).
 * The stream carries only the declared live events (`liveEventNames`).
 * The completion keeps package 7's names: outcome, end reason and warnings (D12, D22). Only the
 * controller state and the live completion event carry it; the result delivered to Lab and
 * Product (`result.ts`) has no warnings.
 *
 * Piece: host
 * Implements: D23, D28
 * Plan: ../../../docs/plans/runtime-target-design.md#delivery
 */
import type { ConversationPosition } from "../../shared/contracts/conversationRecords.ts";
import type { RuntimeEndReason, EndCause } from "../lifecycle/endReasons.ts";
import { closingOutputId, timerAt, type LifecycleState } from "../lifecycle/lifecycle.ts";
import type { DeliveredResult } from "../record/result.ts";

/**
 * The live stream's events, the only ones a page's event stream carries
 * (`docs/plans/runtime-diagnostics.md`, slice 4): the execution's session and provider events and
 * the Runtime's live state, ending and completion. Diagnostics never go on the stream; the Run's
 * log keeps them (`diagnosticLog.ts`).
 */
export const liveEventNames = [
  "session.provider_event",
  "session.connected",
  "session.control_sent",
  "session.failed",
  "session.closed",
  "runtime.conversation_state",
  "runtime.ending",
  "runtime.controller_completed",
] as const;

/** One of the live stream's declared events. */
export type LiveEventName = (typeof liveEventNames)[number];

/**
 * The `runtime.conversation_state` payload: live, the design's step and the time limit; closing,
 * whether it speaks a farewell and its cutoff.
 */
export type ConversationState =
  | Readonly<{ phase: "live"; step: string; deadlineAt: number | null }>
  | Readonly<{ phase: "closing"; farewell: boolean; deadlineAt: number | null }>;

/** The conversation state the browser shows: live, from the step; closing, from the farewell. */
export function conversationState(
  lifecycle: LifecycleState,
  stepLabel: string | null,
): ConversationState | null {
  if (lifecycle.phase === "live" && stepLabel !== null)
    return { phase: "live", step: stepLabel, deadlineAt: timerAt(lifecycle, "TimeLimit") };

  if (lifecycle.phase === "closing")
    return {
      phase: "closing",
      farewell: lifecycle.finalOutput?.outputId === closingOutputId,
      deadlineAt: timerAt(lifecycle, "ClosingCutoff"),
    };

  return null;
}

/**
 * Where the interview stands as Runtime's records name it (#1257), such as
 * `runtime.tool_call_handled`: the live event's conversation state without its deadline, so a
 * record and a live event read alike.
 */
export function conversationPosition(
  lifecycle: LifecycleState,
  stepLabel: string | null,
): ConversationPosition | null {
  const state = conversationState(lifecycle, stepLabel);

  if (state === null) return null;

  return state.phase === "live"
    ? { phase: "live", step: state.step }
    : { phase: "closing", farewell: state.farewell };
}

/** Whether the Run has begun to end: it left starting, live and closing. */
export function hasBegunEnding(lifecycle: LifecycleState): boolean {
  return (
    lifecycle.phase === "ending" || lifecycle.phase === "ended" || lifecycle.phase === "delivered"
  );
}

/** Package 7's `runtime.ending` payload. */
export type EndingPayload = Readonly<{
  endReason: RuntimeEndReason;
  source: string;
  strategy: "graceful_agent_completion" | "hard_stop";
  finalizationCutoffAt: number;
  drainDeadline: number;
}>;

/**
 * Package 7's `runtime.ending` payload. A closing whose final output was heard ends as an
 * agent's graceful completion; every other end stops at once. Its source is package 7's for the
 * end's cause; a Stop's is the source the request that asked for it named (`stopSource`).
 */
export function endingPayload(
  lifecycle: LifecycleState,
  now: number,
  stopSource: string | null,
): EndingPayload {
  const cutoffAt = timerAt(lifecycle, "EndingCutoff") ?? now;

  return {
    endReason: lifecycle.end?.reason ?? "runtime_failed",
    source: sourceOf(lifecycle.end?.cause ?? "restart", stopSource),
    strategy: lifecycle.finalOutput?.played === true ? "graceful_agent_completion" : "hard_stop",
    finalizationCutoffAt: cutoffAt,
    drainDeadline: Math.max(now, cutoffAt - 1_000),
  };
}

/** The ending of a Run whose stored state no longer decoded: a failure, at once. */
export function failedEndingPayload(now: number): EndingPayload {
  return {
    endReason: "runtime_failed",
    source: "runtime_restart",
    strategy: "hard_stop",
    finalizationCutoffAt: now,
    drainDeadline: now,
  };
}

/**
 * Package 7's `runtime.ending` source for each cause (`interviewFinalizationFSM.ts`,
 * `interviewFinalizationCoordinator.ts`, `interviewRuntimeController.ts`): a Stop's is its
 * request's, `/complete`'s `browser_request` unless it names another; the time limit's is the
 * timebox alarm; the interviewer's finish is its completion; a failure is the session's, lost or
 * failed; a design's fault is the conversation's; a restart loses the session; browser audio
 * that never came and a presence deadline are their timeouts.
 */
const sources = {
  stop: "browser_request",
  time_limit: "timebox_alarm",
  close: "agent_completion",
  failure: "session_failure",
  design_fail: "conversation_native_failure",
  restart: "session_disconnected",
  starting_deadline: "browser_media_ready_timeout",
  presence_grace: "presence_timeout",
} as const satisfies Readonly<Record<EndCause["kind"], string>>;

function sourceOf(cause: string, stopSource: string | null): string {
  const kind = cause.split(":")[0] ?? cause;

  if (kind === "stop" && stopSource !== null) return stopSource;

  if (kind === "failure" && cause.includes("connection_lost")) return "session_disconnected";

  return Object.entries(sources).find(([name]) => name === kind)?.[1] ?? "runtime";
}

/**
 * The completion that the controller state and the live completion event
 * (`runtime.controller_completed`) carry: the frozen result's outcome, end reason and warnings, in package 7's shape. It is not the
 * result delivered to Lab and Product (`terminalResult` in `result.ts`), which has no warnings.
 */
export type Completion = Readonly<{
  runId: string;
  outcome: DeliveredResult["outcome"];
  endReason: DeliveredResult["endReason"];
  warnings: DeliveredResult["warnings"];
}>;

export function completion(runId: string, result: DeliveredResult): Completion {
  return {
    runId,
    outcome: result.outcome,
    endReason: result.endReason,
    warnings: result.warnings,
  };
}

/** The completion of a Run whose stored state no longer decoded. */
export function failedCompletion(runId: string): Completion {
  return { runId, outcome: "failed", endReason: "runtime_failed", warnings: [] };
}

type ControllerPhase = "starting" | "live" | "closing" | "ending" | "ended";

/** The Run's phase (D23); a delivered Run is still `ended`, whose `callback` says it was delivered. */
export function controllerPhase(lifecycle: LifecycleState): ControllerPhase {
  return lifecycle.phase === "delivered" ? "ended" : lifecycle.phase;
}

/** The controller state package 7 answers `/state`, `/presence` and `/complete` with. */
export type ControllerState = {
  runId: string;
  phase: ControllerPhase;
  createdAt: number;
  startedAt: number;
  deadlineAt?: number;
  conversation?: ConversationState;
  sessionId?: string;
  presence: { graceUntil?: number; mediaPresent?: boolean };
  completion?: Completion;
  /**
   * Package 7's delivery summary: whether the frozen result is still being delivered, from when
   * the Run ends until delivery concludes.
   */
  callback: Readonly<{ pending: boolean }>;
  finalization: Readonly<{ stage: string; ending: boolean; terminal: boolean }>;
};

export function controllerState(
  input: Readonly<{
    runId: string;
    createdAt: number;
    sessionId: string | null;
    lifecycle: LifecycleState;
    stepLabel: string | null;
    result: DeliveredResult | null;
  }>,
): ControllerState {
  const { lifecycle } = input;

  const state: ControllerState = {
    runId: input.runId,
    phase: controllerPhase(lifecycle),
    createdAt: input.createdAt,
    startedAt: input.createdAt,
    presence: {},
    callback: { pending: lifecycle.phase === "ended" },
    finalization: {
      stage: lifecycle.phase,
      ending:
        lifecycle.phase !== "starting" &&
        lifecycle.phase !== "live" &&
        lifecycle.phase !== "closing",
      terminal: lifecycle.phase === "ended" || lifecycle.phase === "delivered",
    },
  };

  const deadlineAt = timerAt(lifecycle, "TimeLimit");

  if (deadlineAt !== null) state.deadlineAt = deadlineAt;
  const conversation = conversationState(lifecycle, input.stepLabel);

  if (conversation !== null) state.conversation = conversation;

  if (input.sessionId !== null) state.sessionId = input.sessionId;
  const graceUntil = timerAt(lifecycle, "PresenceGrace");

  if (graceUntil !== null) state.presence.graceUntil = graceUntil;

  if (lifecycle.mediaPresent !== null) state.presence.mediaPresent = lifecycle.mediaPresent;

  if (input.result !== null) state.completion = completion(input.runId, input.result);

  return state;
}

/** The state of a Run whose stored state no longer decoded: ended, as `runtime_failed`. */
export function failedControllerState(runId: string, createdAt: number): ControllerState {
  return {
    runId,
    phase: "ended",
    createdAt,
    startedAt: createdAt,
    presence: {},
    completion: failedCompletion(runId),
    callback: { pending: false },
    finalization: { stage: "ended", ending: true, terminal: true },
  };
}
