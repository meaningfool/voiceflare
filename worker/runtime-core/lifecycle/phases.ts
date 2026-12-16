/**
 * The Run's phases: starting, live, closing, ending, ended, delivered; there is no separate
 * finalizing phase. Only the Lifecycle changes the phase. There is no notion of a step
 * here: steps are the Design's.
 *
 * Piece: lifecycle
 * Implements: none
 */

export const phases = ["starting", "live", "closing", "ending", "ended", "delivered"] as const;

export type Phase = (typeof phases)[number];

/** Phases in which the execution may still be acting: a restart here needs a fresh Performer. */
export function beforeEnded(phase: Phase): boolean {
  return phases.indexOf(phase) < phases.indexOf("ended");
}
