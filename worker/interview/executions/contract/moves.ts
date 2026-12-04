/**
 * The moves an execution carries out: speech only. A Design proposes timers too, which run/
 * carries out the same way for every execution; Carry out receives the speech moves the
 * Lifecycle applied (D2). A `speak` asks the model for a reply once the output in flight has
 * finished; a `cut` stops the output it names.
 *
 * Piece: executions/contract
 * Implements: none
 * Plan: ../../../../docs/plans/runtime-target-design.md#vocabulary
 */

export type SpeechMove = Readonly<{ kind: "speak" }> | Readonly<{ kind: "cut"; outputId: string }>;
