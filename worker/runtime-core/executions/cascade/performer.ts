/**
 * The Cascade execution: Performers that hold the Cascade state in memory and expose its two
 * faces, Translate and Carry out. An execution is built from its settings: whether the
 * participant may interrupt, which every execution honours. Cascade owns its turn loop, so it
 * supports both reply modes, automatic and gated, and observes, asking its decision model silent
 * questions; each Performer replies as its design's reply mode says. It may report Cascade's result
 * warning (`worker/providers/cascade/usage.ts`) under the same name. A fresh Performer after a
 * restart knows only what the stored handle keeps.
 *
 * Piece: executions/cascade
 * Implements: none
 */
import type { Execution, ExecutionCapabilities, Performer } from "../contract/performer.ts";
import { carryOut } from "./carryOut.ts";
import type { CascadeCommand, CascadeRaw } from "./messages.ts";
import {
  handleOf,
  initialState,
  playbackOf,
  restoredState,
  type CascadeSettings,
  type CascadeState,
} from "./state.ts";
import { track, translate } from "./translate.ts";

/**
 * What a design may need of Cascade: it owns its turn loop, so it replies automatically or only
 * when the Design asks, and it observes.
 */
export const cascadeCapabilities: ExecutionCapabilities = {
  replies: ["automatic", "gated"],
  observe: true,
};

export function cascadeExecution(settings: CascadeSettings): Execution<CascadeRaw, CascadeCommand> {
  return {
    name: "cascade",
    capabilities: cascadeCapabilities,
    interruption: settings.interruption,
    resultWarnings: cascadeResultWarnings,
    create: (replies) => performerOf(initialState(settings, replies)),
    fresh: (handle) => performerOf(restoredState(settings, handle)),
  };
}

/**
 * Cascade's result warnings, copied from `cascadeResultWarnings` in
 * `worker/providers/cascade/usage.ts`, which this folder may not import; a test fails if the two
 * differ. Speech after Ending closed input may leave the final answer incomplete.
 */
const cascadeResultWarnings = ["final_input_may_be_incomplete"] as const;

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
        delivered: work.delivered,
        warnings: work.warnings,
      };
    },
  };
}
