/**
 * The moves an execution carries out: speech only. A Design proposes more kinds of move (timers
 * and tasks), which run/ and tasks/ carry out the same way for every execution; Carry out
 * receives the speech moves the Lifecycle applied (D2). A `speak` source is the model's reply or
 * a source a capability adds; an execution reads a capability's source through its module.
 *
 * Piece: executions/contract
 * Implements: none
 * Plan: ../../../../docs/plans/runtime-target-design.md#vocabulary
 */

/** Where speech comes from: `{ kind: "model" }`, or a source a capability adds. */
export type SpeechSource = Readonly<{ kind: string }> & Readonly<Record<string, unknown>>;

/** What happens to the output already playing: cut it, or let it finish first. */
export type InFlight = "cut" | "finish";

export type SpeechMove =
  | Readonly<{ kind: "speak"; source: SpeechSource; inFlight: InFlight }>
  | Readonly<{ kind: "cut"; outputId: string }>;
