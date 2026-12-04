/**
 * The Cascade execution: Performers that hold the Cascade state in memory and expose its two
 * faces, Translate and Carry out (R12). It offers automatic and held replies, tool calls and
 * verbatim sentences, whatever its settings (D25), and honours the Run's interruption setting
 * (D9). Like package 7's Cascade kit, it declares no
 * result warning of the kit's own (`cascadeResultWarnings` in
 * `worker/providers/cascade/warnings.ts`, D22); it declares the one package 7's Runtime gives
 * for a session closed with an answer pending (`reconcileProviderClosureWarnings` in
 * `worker/runtime/conversationObserve.ts`, its active input item), since only the Cascade
 * Performer knows the words heard and not settled: it reports it with the release's answer.
 * A fresh Performer after a restart knows only the stored handle: the session, and the commit
 * of words heard and not settled (R12). Package 7's Cascade conversation runs in the Runtime's
 * own process, so nothing else of it outlives a restart; its Runtime keeps the pending input with
 * its final input, and warns when the released session closes with it.
 *
 * Piece: executions/cascade
 * Implements: R12, D25, D22, D9
 * Plan: ../../../../docs/plans/runtime-target-design.md#stages
 */
import { automaticReply } from "../../capabilities/automaticReply.ts";
import { heldReply } from "../../capabilities/heldReply.ts";
import { toolCalls } from "../../capabilities/toolCalls.ts";
import { verbatimSentence } from "../../capabilities/verbatimSentence.ts";
import { defaultInterruption, type Interruption } from "../contract/interruption.ts";
import type { Execution, Performer } from "../contract/performer.ts";
import { carryOut } from "./carryOut.ts";
import type { CascadeCommand, CascadeRaw } from "./messages.ts";
import { handleOf, initialState, playbackOf, restoredState, type CascadeState } from "./state.ts";
import { track, translate } from "./translate.ts";

/** Cascade for a Run whose Start set this interruption (D9). */
export function cascadeExecutionWith(
  interruption: Interruption,
): Execution<CascadeRaw, CascadeCommand> {
  return {
    name: "cascade",
    interruption,
    capabilities: [automaticReply, heldReply, toolCalls, verbatimSentence],
    resultWarnings: ["session_closed_with_pending_input"],
    create: () => performerOf({ ...initialState, interruption }),
    fresh: (handle) => performerOf(restoredState(interruption, handle)),
  };
}

/** Cascade for a Run that sets no interruption: not allowed (D9). */
export const cascadeExecution = cascadeExecutionWith(defaultInterruption);

function performerOf(state: CascadeState): Performer<CascadeRaw, CascadeCommand> {
  return {
    playback: playbackOf(state),
    handle: handleOf(state),
    translate(input) {
      const [next, events] = translate(state, input);

      return { performer: performerOf(next), events };
    },
    track: (event) => performerOf(track(state, event)),
    carryOut(input) {
      const work = carryOut(state, input);

      return {
        performer: performerOf(work.state),
        commands: work.commands,
        clock: work.clock,
        cut: work.cut,
        // Cascade's release observes nothing it could miss: it reports no warning as it starts.
        warnings: [],
      };
    },
  };
}
