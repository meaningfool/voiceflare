/**
 * The Cascade execution: Performers that hold the Cascade state in memory and expose its two
 * faces, Translate and Carry out (R12). An execution is built from its settings: whether the
 * participant may interrupt, which every execution honours (D9). It may report Cascade's result
 * warning (`worker/providers/cascade/usage.ts`) under the same name. A fresh Performer after a
 * restart knows only what the stored handle keeps (R12).
 *
 * Piece: executions/cascade
 * Implements: R12, D22
 */
import type { Execution, Performer } from "../contract/performer.ts";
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

export function cascadeExecution(settings: CascadeSettings): Execution<CascadeRaw, CascadeCommand> {
  return {
    name: "cascade",
    interruption: settings.interruption,
    resultWarnings: cascadeResultWarnings,
    create: () => performerOf(initialState(settings)),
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
        warnings: work.warnings,
      };
    },
  };
}
