/**
 * The voice Gate's test option (#1059) at Gemini Live's edge (`gate.ts`): each command as Gemini's
 * driver gets it under a Run's options. Gemini's setup offers no tools, so under `noTools` the
 * command that gives them later is the one withheld; the instructions are unchanged.
 *
 * Piece: host
 * Implements: none
 * I/O: none; Gemini Live's part sends what it lets through (`geminiLive.ts`).
 */
import type { GateTestOptions } from "../../../shared/contracts/gateTestOptions.ts";
import type { GeminiLiveCommand } from "../../executions/geminiLive/messages.ts";

/** Whether the driver gets the command under the Run's options, or under none when null. */
export function reachesGemini(command: GeminiLiveCommand, options: GateTestOptions | null) {
  return command.op !== "tools_on" || options?.noTools !== true;
}
