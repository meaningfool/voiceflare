/**
 * The Gemini Live execution: Performers that hold the Gemini Live state in memory and expose its
 * two faces, Translate and Carry out (R12). An execution is built from its settings: whether the
 * participant may interrupt, which every execution honours (D9). It may report Gemini Live's
 * result warning (`worker/providers/geminiLive/usage.ts`) under the same name. A fresh Performer
 * after a restart knows only what the stored handle keeps (R12).
 *
 * Piece: executions/geminiLive
 * Implements: R12, D22
 */
import type { Execution, Performer } from "../contract/performer.ts";
import { carryOut } from "./carryOut.ts";
import type { GeminiLiveCommand, GeminiLiveRaw } from "./messages.ts";
import {
  handleOf,
  initialState,
  playbackOf,
  restoredState,
  type GeminiLiveSettings,
  type GeminiLiveState,
} from "./state.ts";
import { track, translate } from "./translate.ts";

export function geminiLiveExecution(
  settings: GeminiLiveSettings,
): Execution<GeminiLiveRaw, GeminiLiveCommand> {
  return {
    name: "gemini-live",
    interruption: settings.interruption,
    resultWarnings: geminiLiveResultWarnings,
    create: () => performerOf(initialState(settings)),
    fresh: (handle) => performerOf(restoredState(settings, handle)),
  };
}

/**
 * Gemini Live's result warnings, copied from `geminiLiveResultWarnings` in
 * `worker/providers/geminiLive/usage.ts`, which this folder may not import; a test fails if the
 * two differ. Speech after Ending closed input may leave the final answer incomplete.
 */
const geminiLiveResultWarnings = ["final_input_may_be_incomplete"] as const;

function performerOf(state: GeminiLiveState): Performer<GeminiLiveRaw, GeminiLiveCommand> {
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
