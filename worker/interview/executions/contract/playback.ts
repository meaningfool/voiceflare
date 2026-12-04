/**
 * The playback state Translate keeps (S1): every output the execution knows, the step it was
 * created in, the tools the view it started from offered, how far it got, and whether audio is
 * playing. The Lifecycle reads it to note the final output and to choose Ending's operations;
 * run/ reads it to keep events tied to cut outputs, and calls to tools the output's own view did
 * not offer, away from the Design (X4).
 *
 * Every execution reports an output's stages the same way: requested when Carry out asks for
 * it, started when the provider begins producing it, ended when the provider has produced all
 * of it, played when its audio finished playing, and cut when it stopped before that. An output
 * the provider starts on its own is never requested. The Lifecycle's choice of the reply left to
 * finish and of the reply to cancel in Ending rests on these stages.
 *
 * An output's stage only moves forward, and `played` and `cut` are terminal: a message that
 * arrives after a cut (a late transcript, a provider's end of response) never makes the output
 * heard again (X3).
 *
 * Piece: executions/contract
 * Implements: X3, X4
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */

export const outputStages = ["requested", "started", "ended", "played", "cut"] as const;

export type OutputStage = (typeof outputStages)[number];

export type OutputPlayback = Readonly<{
  outputId: string;
  step: string;
  /** The names of the tools the view this output started from offered. */
  offered: readonly string[];
  stage: OutputStage;
}>;

export type PlaybackState = Readonly<{
  outputs: readonly OutputPlayback[];
  audioPlaying: boolean;
}>;

/** No output known and nothing playing: a fresh Performer, or none at all. */
export const silentPlayback: PlaybackState = { outputs: [], audioPlaying: false };

/** The stage an output reaches when `next` is reported: forward only; played and cut stay. */
export function advancedStage(current: OutputStage, next: OutputStage): OutputStage {
  if (current === "played" || current === "cut") return current;

  return outputStages.indexOf(next) > outputStages.indexOf(current) ? next : current;
}

export function isCut(playback: PlaybackState, outputId: string): boolean {
  return playback.outputs.some((output) => output.outputId === outputId && output.stage === "cut");
}

/** Whether the view an output started from offered the tool a call names (X4). */
export function wasOffered(playback: PlaybackState, outputId: string, tool: string): boolean {
  return playback.outputs.some(
    (output) => output.outputId === outputId && output.offered.includes(tool),
  );
}
