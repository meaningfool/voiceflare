/**
 * The Run's phases: starting, live, closing, ending, ended, delivered; there is no separate
 * finalizing phase (D23). Only the Lifecycle changes the phase (D2). There is no notion of a step
 * here: steps are the Design's.
 *
 * Piece: lifecycle
 * Implements: D23, R8
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */

export const phases = ["starting", "live", "closing", "ending", "ended", "delivered"] as const;

export type Phase = (typeof phases)[number];

/** Phases in which the execution may still be acting: a restart here needs a fresh Performer. */
export function beforeEnded(phase: Phase): boolean {
  return phases.indexOf(phase) < phases.indexOf("ended");
}
