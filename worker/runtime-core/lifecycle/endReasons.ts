/**
 * End reasons and closing warnings: the Lifecycle sets the end reason from what caused the end;
 * designs never supply it (D12). A `close` in the time-limit pass ends with `timebox_reached`,
 * any other with `agent_requested_end`. A Stop carries its cause, the end reason package 7 gives
 * the outside request that asked for it: the participant's Stop (`participant_stopped`), a page
 * that left (`participant_disconnected`), an application whose own start failed
 * (`runtime_failed`, Product's required stop); that reason ends a Run stopped while starting or
 * live. The reasons, warnings and outcomes are package 7's
 * lists, imported one-way from `worker/shared/runtimeControllerCallback.ts`, never copied.
 *
 * Once closing has set the reason, it is kept: a later Stop, failure, restart, cutoff or the end of
 * a presence grace that started while live ends the closing early and adds the warning that says
 * why the closing was not heard (R8, D20, D22); a participant who left is treated as one who
 * stopped. When the closing's final output is a reply left to finish rather than a farewell (the
 * input sets none), the warning is package 7's `agent_output_not_fully_delivered` whatever the
 * cause. After the final output has played (during the margin) the closing was heard, so no
 * warning is added (#1018).
 *
 * The outcome Product receives is completed with the end reason when the participant, the time
 * limit or the interviewer ended the Run, and interrupted otherwise. A provider failure that ends
 * a closing interrupts it too, with the reason kept, as package 7 interrupts a Conversation whose
 * Runtime failed before its Ending, whatever the execution and the design (#1154).
 *
 * Piece: lifecycle
 * Implements: D12, D20, D21, D22, R8
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */
import type {
  RuntimeEndReason,
  RuntimeTerminalOutcome,
  RuntimeWarning,
} from "../../shared/runtimeControllerCallback.ts";

export type { RuntimeEndReason, RuntimeTerminalOutcome, RuntimeWarning };

/**
 * What a Stop names as its cause: the end reason package 7 gives the request that asked for it
 * (`/complete` with its end reason, or Product's required stop as `runtime_failed`). Never
 * `agent_requested_end`: only the interviewer side ends a Run as the agent (D12).
 */
export type StopCause = Exclude<RuntimeEndReason, "agent_requested_end">;

/** What takes the Run out of starting or live, and so decides the end reason. */
export type EndCause =
  | Readonly<{ kind: "stop"; cause: StopCause }>
  | Readonly<{ kind: "time_limit" }>
  | Readonly<{ kind: "close" }>
  | Readonly<{ kind: "failure"; detail: string }>
  | Readonly<{ kind: "design_fail"; detail: string }>
  | Readonly<{ kind: "restart" }>
  | Readonly<{ kind: "starting_deadline" }>
  | Readonly<{ kind: "presence_grace" }>;

/** What ends a closing, whose reason is already set. */
export type ClosingEndCause =
  | Readonly<{ kind: "stop" }>
  | Readonly<{ kind: "presence_grace" }>
  | Readonly<{ kind: "failure"; detail: string }>
  | Readonly<{ kind: "restart" }>
  | Readonly<{ kind: "closing_cutoff" }>
  | Readonly<{ kind: "margin_end" }>;

const reasonByCause = {
  time_limit: "timebox_reached",
  close: "agent_requested_end",
  failure: "runtime_failed",
  design_fail: "runtime_failed",
  restart: "runtime_failed",
  starting_deadline: "runtime_failed",
  presence_grace: "participant_disconnected",
} as const satisfies Record<Exclude<EndCause["kind"], "stop">, RuntimeEndReason>;

/** The warning a cause adds when it ends a closing whose farewell has not yet played. */
const closingWarningByCause = {
  stop: "closing_interrupted",
  presence_grace: "closing_interrupted",
  failure: "closing_response_failed",
  restart: "closing_recovery_uncertain",
  closing_cutoff: "closing_cutoff_exhausted",
  margin_end: null,
} as const satisfies Record<ClosingEndCause["kind"], RuntimeWarning | null>;

export function endReasonFor(cause: EndCause): RuntimeEndReason {
  return cause.kind === "stop" ? cause.cause : reasonByCause[cause.kind];
}

export function outcomeFor(reason: RuntimeEndReason): RuntimeTerminalOutcome {
  return reason === "runtime_failed" ? "failed" : "ended";
}

/** The end reasons Product counts as a completed interview; any other interrupts it. */
const completingReasons = [
  "participant_stopped",
  "timebox_reached",
  "agent_requested_end",
] as const satisfies readonly RuntimeEndReason[];

export type CompletingReason = (typeof completingReasons)[number];

export function isCompletingReason(reason: RuntimeEndReason): reason is CompletingReason {
  return completingReasons.some((candidate) => candidate === reason);
}

/** Whether a closing ended this way interrupts the interview: only a provider failure does. */
export function interruptsClosing(cause: ClosingEndCause): boolean {
  return cause.kind === "failure";
}

/**
 * The warning for a closing ended before its final output played: the cause's own for a
 * farewell; for a reply left to finish, that the agent's output was not fully delivered.
 */
export function closingWarningFor(
  cause: ClosingEndCause,
  retainedReply: boolean,
): RuntimeWarning | null {
  if (cause.kind === "margin_end") return null;

  return retainedReply ? "agent_output_not_fully_delivered" : closingWarningByCause[cause.kind];
}

export function describeCause(cause: EndCause | ClosingEndCause): string {
  if ("detail" in cause) return `${cause.kind}: ${cause.detail}`;

  return "cause" in cause ? `${cause.kind}: ${cause.cause}` : cause.kind;
}
