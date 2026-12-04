/**
 * The Performer contract: an execution's logic as an immutable value with two faces.
 * Translate (S1) turns a raw driver message, or one of its own timers, into typed events and
 * keeps the playback state; Carry out (S4) turns the phase, applied moves, directives and the
 * view into driver commands and sets its timers. Its state is in memory only; after a restart a
 * fresh Performer is made from the stored execution handle, to carry out Ending (R12).
 *
 * The execution handle is opaque to the Run: it holds what the execution needs to carry out
 * Ending after a restart. The Performer keeps it up to date as its reports change what it
 * holds, and the pass writes it with the Lifecycle (R12).
 *
 * Carry out reports the result warnings that carrying out a directive gives rise to, such as
 * what the release cannot observe, in the pass that starts it (D22).
 *
 * An execution says which capabilities it offers, given its settings; Start checks them against
 * what the design requires (D25). What every execution implements whatever the design (its
 * Performer, the playback state, the closing directive, Ending's operations) is the execution
 * contract, not a capability. So is the Run's interruption setting, which every execution
 * honours (D9, `interruption.ts`).
 *
 * Piece: executions/contract
 * Implements: R12, S4, D25, D22, D9
 * Plan: ../../../../docs/plans/runtime-target-design.md#stages
 */
import type { AnyCapability } from "../../capabilities/capability.ts";
import type { Directive } from "./directives.ts";
import type { DriverEvent, ResultWarning } from "./events.ts";
import type { Interruption } from "./interruption.ts";
import type { SpeechMove } from "./moves.ts";
import type { PlaybackState } from "./playback.ts";
import type { PerformerTimerValue } from "./timers.ts";
import type { View } from "./view.ts";

/** The Run's phase as Carry out reads it (S4): only live allows unrequested replies (X2). */
export type ExecutionPhase = "starting" | "live" | "closing" | "ending" | "ended" | "delivered";

/** Translate's inputs: a raw driver message, or one of the Performer's timers fired (D26). */
export type TranslateInput<Raw> =
  | Readonly<{ kind: "raw"; raw: Raw }>
  | Readonly<{ kind: "timer"; timer: PerformerTimerValue }>;

/** Carry out's own timers, set on the one clock and cleared by id (R11, D26). */
export type ClockRequest =
  | Readonly<{ kind: "set"; timer: PerformerTimerValue; at: number }>
  | Readonly<{ kind: "clear"; timerId: string }>;

export type Translation<Raw, Command> = Readonly<{
  performer: Performer<Raw, Command>;
  /** One raw message may hold several events; the pass takes one per pass. */
  events: readonly DriverEvent[];
}>;

export type CarryOutInput = Readonly<{
  phase: ExecutionPhase;
  /** The pass's driver event, or null for any other event and when the Run is created. */
  event: DriverEvent | null;
  moves: readonly SpeechMove[];
  directives: readonly Directive[];
  /** The Design's current view while it exists; null once the Design is dropped. */
  view: View | null;
  now: number;
}>;

/** An output Carry out cut in this pass, with the text it had submitted, for the Record (X3). */
export type CutOutput = Readonly<{ outputId: string; step: string; text: string }>;

export type CarryOut<Raw, Command> = Readonly<{
  performer: Performer<Raw, Command>;
  commands: readonly Command[];
  clock: readonly ClockRequest[];
  cut: readonly CutOutput[];
  /** Package 7's result warnings that carrying out this pass's directives gives rise to (D22). */
  warnings: readonly ResultWarning[];
}>;

export interface Performer<Raw, Command> {
  readonly playback: PlaybackState;
  /** The execution handle as the execution now holds it; null before it connected (R12). */
  readonly handle: string | null;
  translate(input: TranslateInput<Raw>): Translation<Raw, Command>;
  /** S1's per-event half: update the playback state for the event this pass handles. */
  track(event: DriverEvent): Performer<Raw, Command>;
  carryOut(input: CarryOutInput): CarryOut<Raw, Command>;
}

/** One execution, configured by its settings: makes Performers, and says what it offers. */
export interface Execution<Raw, Command> {
  readonly name: string;
  /** Whether the Run lets the participant interrupt the interviewer, which it honours (D9). */
  readonly interruption: Interruption;
  /** The capabilities it offers, given its settings (D25). */
  readonly capabilities: readonly AnyCapability[];
  /** The result warnings it may report: package 7's for this execution, by name (D22). */
  readonly resultWarnings: readonly ResultWarning[];
  create(): Performer<Raw, Command>;
  /** A Performer for a Run that restarted: it knows nothing but the stored handle. */
  fresh(handle: string | null): Performer<Raw, Command>;
}
