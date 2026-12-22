/**
 * The Realtime execution: Performers that hold the Realtime state in memory and expose its two
 * faces, Translate and Carry out. An execution is built from its settings, which choose its
 * turn detection and whether the participant may interrupt; OpenAI speaks only through its model.
 * It may report the Realtime result warnings (`worker/providers/openaiRealtime/warnings.ts`)
 * under the same names, and the ones given when the session closes with an answer awaiting its
 * transcript, or when the closing's farewell reply fails after its audio began. A fresh
 * Performer after a restart knows only what the stored handle keeps.
 *
 * Piece: executions/realtime
 * Implements: none
 */
import type { Execution, ExecutionCapabilities, Performer } from "../contract/performer.ts";
import { carryOut } from "./carryOut.ts";
import type { RealtimeCommand, RealtimeRaw } from "./messages.ts";
import {
  handleOf,
  initialState,
  playbackOf,
  restoredState,
  type RealtimeSettings,
  type RealtimeState,
} from "./state.ts";
import { track, translate } from "./translate.ts";

/** What a design may need of Realtime: OpenAI's model replies on its own, and observes nothing. */
export const realtimeCapabilities: ExecutionCapabilities = {
  replies: ["automatic"],
  observe: false,
};

export function realtimeExecution(
  settings: RealtimeSettings,
): Execution<RealtimeRaw, RealtimeCommand> {
  return {
    name: "realtime",
    capabilities: realtimeCapabilities,
    interruption: settings.interruption,
    resultWarnings: [...realtimeResultWarnings, closedWithPendingInput, closingLeaked],
    create: () => performerOf(initialState(settings)),
    fresh: (handle) => performerOf(restoredState(settings, handle)),
  };
}

/**
 * The Realtime result warnings, copied from `realtimeResultWarnings` in
 * `worker/providers/openaiRealtime/warnings.ts`, which this folder may not import; a test fails
 * if the two differ. Speech after Ending closed input may leave the final answer incomplete, a
 * repeated speech start makes it ambiguous, and a side connection that closed unexpectedly or was
 * open when the Runtime restarted may have carried events the Run never received.
 */
const realtimeResultWarnings = [
  "final_input_may_be_incomplete",
  "ambiguous_final_activity",
  "provider_observation_gap",
] as const;

/**
 * The warning of a session closed while an answer committed still awaited its transcript. Only
 * the Realtime Performer knows that answer: it reports the warning with the release's answer.
 */
const closedWithPendingInput = "session_closed_with_pending_input";

/**
 * The warning that output leaked past the end when a farewell closing reply fails after its
 * audio began; only the Realtime Performer knows the reply ended on its own while its audio
 * played (#1154).
 */
const closingLeaked = "post_end_output_leaked";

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
        // No design that hears how much of a cut output was delivered runs on Realtime.
        delivered: [],
        warnings: work.warnings,
      };
    },
  };
}
