/**
 * Interruption, part of the execution contract: whether the participant may interrupt the
 * interviewer is a setting of each Run, chosen at Start (D11), and every execution honours it
 * the same way (D9). A Run that sets nothing does not allow it.
 *
 * - Allowed: speech over the interviewer cuts the output in flight at once, and the
 *   participant's words are a normal turn (X3).
 * - Not allowed: the execution never cuts the interviewer for speech over it. The commit that
 *   speech goes into is ignored: it reaches no Design, no reply answers it, and the Record keeps
 *   its words marked as spoken over the interviewer and ignored. The execution assumes such
 *   speech can still reach its provider past the browser's microphone switch-off. A provider
 *   that cuts the interviewer's audio itself on hearing it, as OpenAI's Realtime WebRTC call
 *   does, is not fought: the execution reports that output cut, and the Record marks it (#10).
 * - In closing, input is closed in both modes.
 *
 * The interviewer speaks while an output is being produced or its audio plays, as the execution
 * observes it: from the provider starting the output until it was produced without audio, played
 * or was cut.
 *
 * Piece: executions/contract
 * Implements: D9, X3
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */

export type Interruption = "allowed" | "not_allowed";

/** What a Run that sets no interruption gets. */
export const defaultInterruption: Interruption = "not_allowed";
