/**
 * Realtime's procedures, written as data (D13): the fixed sequence of provider operations Carry
 * out uses for one move, each a list of commands to send and conditions to wait for, with the
 * time each acknowledgement may take (X8). A procedure never reads interview or Run state: a
 * session update it sends is built when its step runs, from the view current then, so restored
 * values come from the current view (X5).
 *
 * - The move (`speak` that cuts, D17, #1022), after package 7's conversing entry
 *   (`worker/providers/openaiRealtime/conversing.ts`): the speech in flight was cut when the move
 *   was applied; automatic replies are suspended while the view's instructions and tools reach
 *   the model; replies still being produced settle; the move's reply is asked for, tagged with
 *   the procedure; automatic replies come back from the current view.
 * - A reply (`speak` that lets the output finish, a held step's reply, the opening): once
 *   nothing is left to hear, the session gets the current view if it changed, then the reply is
 *   asked for.
 *
 * Each turn detection keeps `interrupt_response` off, as package 7's Realtime does: Phase B keeps
 * package 7's non-interruptible microphone, so OpenAI never cuts a reply when the participant
 * starts speaking (D9). A suspension turns off only `create_response`.
 *
 * Piece: executions/realtime
 * Implements: D13, X5, X8, D17, D9
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */
import { repliesAutomatically } from "../../capabilities/automaticReply.ts";
import { toolsOf } from "../../capabilities/toolCalls.ts";
import type { View } from "../contract/view.ts";
import type { ProviderTool, SessionConfig } from "./messages.ts";
import type { Procedure, ProcedureStep, RealtimeSettings, Turns, ViewSnapshot } from "./state.ts";

/**
 * How long OpenAI may take to acknowledge a session update, to create a reply asked for, or to
 * settle the replies being produced. Package 7 bounds a Realtime node only by the interview's
 * deadline; this procedure timeout was set in Phase A at 10 s, and lowered to 5 s in the #1082
 * review so that a stuck interview fails sooner (#1231).
 */
export const acknowledgementMs = 5_000;

/** How long a commit of the participant's last words may take: Cascade's settling bound. */
export const inputSettleMs = 10_000;

/** The parameters every tool takes: none (package 7's `finishInterviewTool.parameters`). */
const noParameters: ProviderTool["parameters"] = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

/** The session a view asks for, with turn detection as a procedure needs it. */
export function sessionFor(view: View, turns: Turns, settings: RealtimeSettings): SessionConfig {
  if (turns === "closed")
    return { instructions: view.instructions, tools: [], turnDetection: null };

  return {
    instructions: view.instructions,
    tools: toolsOf(view).map(({ name, description }) => ({
      type: "function",
      name,
      description,
      parameters: noParameters,
    })),
    turnDetection: {
      type: settings.turnDetection.type,
      eagerness: settings.turnDetection.eagerness,
      create_response: turns === "current" && repliesAutomatically(view),
      interrupt_response: false,
    },
  };
}

/** What a session built for a view gives a reply that starts from it. */
export function snapshotOf(view: View, session: SessionConfig): ViewSnapshot {
  return {
    stepLabel: view.stepLabel,
    offered: session.tools.map(({ name }) => name),
    automatic: session.turnDetection?.create_response ?? false,
  };
}

export function sameSession(left: SessionConfig | null, right: SessionConfig): boolean {
  return left !== null && JSON.stringify(left) === JSON.stringify(right);
}

export function moveProcedure(procedureId: string): Procedure {
  return procedure(procedureId, [
    { kind: "update", turns: "suppressed" },
    { kind: "await", wait: "updates_acknowledged", timeoutMs: acknowledgementMs },
    { kind: "await", wait: "settled", timeoutMs: acknowledgementMs },
    { kind: "respond" },
    { kind: "await", wait: "created", timeoutMs: acknowledgementMs },
    { kind: "update", turns: "current" },
    { kind: "await", wait: "updates_acknowledged", timeoutMs: acknowledgementMs },
  ]);
}

export function replyProcedure(procedureId: string): Procedure {
  return procedure(procedureId, [
    { kind: "await", wait: "idle", timeoutMs: null },
    { kind: "update", turns: "current" },
    { kind: "await", wait: "updates_acknowledged", timeoutMs: acknowledgementMs },
    { kind: "respond" },
    { kind: "await", wait: "created", timeoutMs: acknowledgementMs },
  ]);
}

/** A procedure's command is named for its procedure and its step: `move-2.3`, `closing.2`. */
export function procedureEventId(procedureId: string, step: number): string {
  return `${procedureId}.${String(step)}`;
}

/** The procedure a command's event id names, or null for a command no procedure sent. */
export function procedureOfEventId(eventId: string): string | null {
  return /^((?:move|reply)-\d+|closing)\.\d+$/.exec(eventId)?.[1] ?? null;
}

export function procedure(procedureId: string, steps: readonly ProcedureStep[]): Procedure {
  return { procedureId, steps, next: 0, armed: false, sent: [] };
}
