/**
 * The Realtime execution: Performers that hold the Realtime state in memory and expose its two
 * faces, Translate and Carry out (R12). An execution is built from its settings, which choose its
 * turn detection; whatever they are, it offers automatic replies, held replies (OpenAI's turn
 * detection with `create_response` off, as package 7's conversing entry suspends automatic
 * replies, then a reply the Performer asks for) and tool calls, and no verbatim sentence: OpenAI
 * speaks only through its model (D25). It may report package 7's Realtime result warnings
 * (`worker/providers/openaiRealtime/warnings.ts`) under the same names, and the one package 7's
 * Runtime gives when the session closes with an answer awaiting its transcript, or when the
 * closing's farewell reply fails after its audio began (D22). A fresh
 * Performer after a restart knows only what the stored handle keeps (R12).
 *
 * Piece: executions/realtime
 * Implements: R12, D25, D22
 * Plan: ../../../../docs/plans/runtime-target-design.md#stages
 */
import { automaticReply } from "../../capabilities/automaticReply.ts";
import { heldReply } from "../../capabilities/heldReply.ts";
import { toolCalls } from "../../capabilities/toolCalls.ts";
import type { Execution, Performer } from "../contract/performer.ts";
import { carryOut } from "./carryOut.ts";
import type { RealtimeCommand, RealtimeRaw } from "./messages.ts";
import {
  defaultRealtimeSettings,
  handleOf,
  initialState,
  playbackOf,
  restoredState,
  type RealtimeSettings,
  type RealtimeState,
} from "./state.ts";
import { track, translate } from "./translate.ts";

export function realtimeExecution(
  settings: RealtimeSettings,
): Execution<RealtimeRaw, RealtimeCommand> {
  return {
    name: "realtime",
    interruption: settings.interruption,
    capabilities: [automaticReply, heldReply, toolCalls],
    resultWarnings: [...realtimeResultWarnings, closedWithPendingInput, closingLeaked],
    create: () => performerOf(initialState(settings)),
    fresh: (handle) => performerOf(restoredState(settings, handle)),
  };
}

/**
 * Package 7's Realtime result warnings, copied from `realtimeResultWarnings` in
 * `worker/providers/openaiRealtime/warnings.ts`, which this folder may not import; a test fails
 * if the two differ. Speech after Ending closed input may leave the final answer incomplete, a
 * repeated speech start makes it ambiguous, and a side connection that closed unexpectedly or was
 * open when the Runtime restarted may have carried events the Run never received.
 */
export const realtimeResultWarnings = [
  "final_input_may_be_incomplete",
  "ambiguous_final_activity",
  "provider_observation_gap",
] as const;

/**
 * Package 7's Runtime warns of a session closed while an answer committed still awaited its
 * transcript (`reconcileProviderClosureWarnings` in `worker/runtime/conversationObserve.ts`, its
 * active input item). Only the Realtime Performer knows that answer: it reports the warning with
 * the release's answer.
 */
const closedWithPendingInput = "session_closed_with_pending_input";

/**
 * Package 7's Runtime warns that output leaked past the end when a farewell closing reply fails
 * after its audio began (`reply_delivery_started` in `worker/runtime/conversationObserve.ts`,
 * which observes that closing inside its own Ending); only the Realtime Performer knows the reply
 * ended on its own while its audio played (#1154).
 */
const closingLeaked = "post_end_output_leaked";

/** Realtime with package 7's default settings. */
export const defaultRealtime = realtimeExecution(defaultRealtimeSettings);

function performerOf(state: RealtimeState): Performer<RealtimeRaw, RealtimeCommand> {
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
        warnings: work.warnings,
      };
    },
  };
}
