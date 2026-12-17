/**
 * End reasons and closing warnings: the Lifecycle sets the end reason from what caused the end;
 * designs never supply it. The silence limit a Start sets, run out while live before the
 * participant first spoke, ends the Run with `participant_silent`, which only such a Start can
 * receive. A `close` in the time-limit pass ends with `timebox_reached`,
 * any other with `agent_requested_end`. A Stop carries its cause, the end reason of the outside
 * request that asked for it: the participant's Stop (`participant_stopped`), a page that left
 * (`participant_disconnected`), an application whose own start failed (`runtime_failed`, its
 * required stop); that reason ends a Run stopped while starting or live. The reasons, warnings
 * and outcomes are the delivery contract's lists, imported one-way from
 * `worker/shared/runtimeControllerCallback.ts`, never copied.
 *
 * Once closing has set the reason, it is kept: a later Stop, failure, restart, cutoff or the end of
 * a presence grace that started while live ends the closing early and adds the warning that says
 * why the closing was not heard; a participant who left is treated as one who
 * stopped. When the closing's final output is a reply left to finish rather than a farewell (the
 * input sets none), the warning is `agent_output_not_fully_delivered` whatever the
 * cause. After the final output has played (during the margin) the closing was heard, so no
 * warning is added (#1018).
 *
 * The outcome the application receives is completed with the end reason when the participant,
 * the time limit or the agent ended the Run, and interrupted otherwise. A provider failure
 * that ends a closing interrupts it too, with the reason kept, whatever the execution and the
 * design (#1154).
 *
 * Piece: lifecycle
 * Implements: none
 */
import type {
  RuntimeEndReason,
  RuntimeTerminalOutcome,
  RuntimeWarning,
} from "../../shared/runtimeControllerCallback.ts";

export type { RuntimeEndReason, RuntimeTerminalOutcome, RuntimeWarning };

/**
 * What a Stop names as its cause: the end reason of the request that asked for it (`/complete`
 * with its end reason, or an application's required stop as `runtime_failed`). Never
 * `agent_requested_end`: only the agent's side ends a Run as the agent; nor
 * `participant_silent`: only the silence limit ends a Run that way.
 */
export type StopCause = Exclude<RuntimeEndReason, "agent_requested_end" | "participant_silent">;

/** What takes the Run out of starting or live, and so decides the end reason. */
export type EndCause =
  | Readonly<{ kind: "stop"; cause: StopCause }>
  | Readonly<{ kind: "time_limit" }>
  | Readonly<{ kind: "close" }>
  | Readonly<{ kind: "failure"; detail: string }>
  | Readonly<{ kind: "design_fail"; detail: string }>
  | Readonly<{ kind: "restart" }>
  | Readonly<{ kind: "starting_deadline" }>
  | Readonly<{ kind: "presence_grace" }>
  | Readonly<{ kind: "silence_limit" }>;

/** What ends a closing, whose reason is already set. */
export type ClosingEndCause =
  | Readonly<{ kind: "stop" }>
  | Readonly<{ kind: "presence_grace" }>
  | Readonly<{ kind: "failure"; detail: string }>
  | Readonly<{ kind: "restart" }>
  | Readonly<{ kind: "closing_cutoff" }>
  | Readonly<{ kind: "output_cut" }>
  | Readonly<{ kind: "margin_end" }>;

const reasonByCause = {
  time_limit: "timebox_reached",
  close: "agent_requested_end",
  failure: "runtime_failed",
  design_fail: "runtime_failed",
  restart: "runtime_failed",
  starting_deadline: "runtime_failed",
  presence_grace: "participant_disconnected",
  silence_limit: "participant_silent",
} as const satisfies Record<Exclude<EndCause["kind"], "stop">, RuntimeEndReason>;

/** The warning a cause adds when it ends a closing whose farewell has not yet played. */
const closingWarningByCause = {
  stop: "closing_interrupted",
  presence_grace: "closing_interrupted",
  failure: "closing_response_failed",
  restart: "closing_recovery_uncertain",
  closing_cutoff: "closing_cutoff_exhausted",
  output_cut: "closing_interrupted",
  margin_end: null,
} as const satisfies Record<ClosingEndCause["kind"], RuntimeWarning | null>;

export function endReasonFor(cause: EndCause): RuntimeEndReason {
  return cause.kind === "stop" ? cause.cause : reasonByCause[cause.kind];
}

export function outcomeFor(reason: RuntimeEndReason): RuntimeTerminalOutcome {
  return reason === "runtime_failed" ? "failed" : "ended";
}

/** The end reasons that count as a completed Run; any other interrupts it. */
const completingReasons = [
  "participant_stopped",
  "timebox_reached",
  "agent_requested_end",
] as const satisfies readonly RuntimeEndReason[];

export type CompletingReason = (typeof completingReasons)[number];

export function isCompletingReason(reason: RuntimeEndReason): reason is CompletingReason {
  return completingReasons.some((candidate) => candidate === reason);
}

/** Whether a closing ended this way interrupts the conversation: only a provider failure does. */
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
