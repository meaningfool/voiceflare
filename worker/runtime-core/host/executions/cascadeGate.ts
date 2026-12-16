/**
 * The voice Gate's test option (#1059) at Cascade's edge (`gate.ts`): each command as Cascade's
 * driver gets it under a Run's options. Under `noTools` the model is asked for each reply with no
 * tools; the instructions and the conversation are unchanged.
 *
 * Piece: host
 * Implements: none
 * I/O: none; Cascade's part sends what it returns (`cascade.ts`).
 */
import type { GateTestOptions } from "../../../shared/contracts/gateTestOptions.ts";
import type { CascadeCommand } from "../../executions/cascade/messages.ts";

/** The command as Cascade's driver gets it under the Run's options, or under none when null. */
export function throughCascadeGate(
  command: CascadeCommand,
  options: GateTestOptions | null,
): CascadeCommand {
  return command.op === "respond" && options?.noTools === true
    ? { ...command, request: { ...command.request, tools: [] } }
    : command;
}
