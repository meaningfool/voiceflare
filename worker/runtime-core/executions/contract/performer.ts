/**
 * The Performer contract: an execution's logic as an immutable value with two faces.
 * Translate (S1) turns a raw driver message, or one of its own timers, into typed events and
 * keeps the playback state; Carry out (S4) turns the phase, applied moves, directives and the
 * view into driver commands and sets its timers. Its state is in memory only; after a restart a
 * fresh Performer is made from the stored execution handle, to carry out Ending.
 *
 * The execution handle is opaque to the Run: it holds what the execution needs to carry out
 * Ending after a restart. The Performer keeps it up to date as its reports change what it
 * holds, and the pass writes it with the Lifecycle.
 *
 * Carry out reports the result warnings that carrying out a directive gives rise to, such as
 * what the release cannot observe, in the pass that starts it. It also reports, for each output it
 * cut in the pass, how much of it was delivered: whether its audio had started, how long and which
 * words played by the cut, and whether its speech gave word timings. Those facts are the
 * Design's alone (the Record keeps its own cut entries), and Carry out is their only source.
 *
 * Every execution implements the whole contract whatever the design: its Performer, automatic
 * replies, tool calls, the playback state, the closing directive and Ending's operations. So is
 * the Run's interruption setting, which every execution honours (`interruption.ts`).
 *
 * An execution also declares, statically, the capabilities a design may need of it: the reply
 * modes it supports, `automatic` (the model replies when a counted turn ends) and `gated` (no
 * reply starts unless the Design asks for one), and whether it can observe, silently asking a
 * decision model typed questions (`observe` moves). The Run starts a design only on an execution
 * that supports what the design declares (`run/start.ts`), and creates the Performer with the
 * design's reply mode.
 *
 * Piece: executions/contract
 * Implements: S4
 */
import type { Directive } from "./directives.ts";
import type { DriverEvent, ResultWarning } from "./events.ts";
import type { Interruption } from "./interruption.ts";
import type { SpeechMove } from "./moves.ts";
import type { PlaybackState } from "./playback.ts";
import type { PerformerTimerValue } from "./timers.ts";
import type { View } from "./view.ts";

/**
 * How replies start: `automatic`, the model replies when a counted turn ends while live; `gated`,
 * no reply starts unless the Design asks for one (`speak`).
 */
export type ReplyMode = "automatic" | "gated";

/** What an execution supports, declared statically: its reply modes, and whether it observes. */
export type ExecutionCapabilities = Readonly<{ replies: readonly ReplyMode[]; observe: boolean }>;

/** The Run's phase as Carry out reads it (S4): only live allows unrequested replies. */
type ExecutionPhase = "starting" | "live" | "closing" | "ending" | "ended" | "delivered";

/** Translate's inputs: a raw driver message, or one of the Performer's timers fired. */
export type TranslateInput<Raw> =
  | Readonly<{ kind: "raw"; raw: Raw }>
  | Readonly<{ kind: "timer"; timer: PerformerTimerValue }>;

/** Carry out's own timers, set on the one clock and cleared by id. */
export type ClockRequest =
  | Readonly<{ kind: "set"; timer: PerformerTimerValue; at: number }>
  | Readonly<{ kind: "clear"; timerId: string }>;

type Translation<Raw, Command> = Readonly<{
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

/** An output Carry out cut in this pass, with the text it had submitted, for the Record. */
export type CutOutput = Readonly<{ outputId: string; step: string; text: string }>;

/**
 * How much of an output Carry out cut in this pass was delivered, for the Design: whether its
 * audio had started playing by the cut, how long it had played and the words heard by then, and
 * whether its speech gave word timings, without which the heard text is its whole text once its
 * audio started. Every cut output has one, heard or not.
 */
export type CutDelivery = Readonly<{
  outputId: string;
  step: string;
  started: boolean;
  heardMs: number;
  heardText: string;
  hasWordTimings: boolean;
}>;

type CarryOut<Raw, Command> = Readonly<{
  performer: Performer<Raw, Command>;
  commands: readonly Command[];
  clock: readonly ClockRequest[];
  cut: readonly CutOutput[];
  /** How much of each output cut in this pass was delivered, for the Design; heard or not. */
  delivered: readonly CutDelivery[];
  /** The result warnings that carrying out this pass's directives gives rise to. */
  warnings: readonly ResultWarning[];
}>;

export interface Performer<Raw, Command> {
  readonly playback: PlaybackState;
  /** The execution handle as the execution now holds it; null before it connected. */
  readonly handle: string | null;
  translate(input: TranslateInput<Raw>): Translation<Raw, Command>;
  /** S1's per-event half: update the playback state for the event this pass handles. */
  track(event: DriverEvent): Performer<Raw, Command>;
  carryOut(input: CarryOutInput): CarryOut<Raw, Command>;
}

/** One execution, configured by its settings: makes Performers. */
export interface Execution<Raw, Command> {
  readonly name: string;
  /** What a design may need of it: the reply modes it supports, and whether it observes. */
  readonly capabilities: ExecutionCapabilities;
  /** Whether the Run lets the participant interrupt the agent, which it honours. */
  readonly interruption: Interruption;
  /** The result warnings it may report, by name. */
  readonly resultWarnings: readonly ResultWarning[];
  /** A Performer for a new Run, replying as the design's reply mode says. */
  create(replies: ReplyMode): Performer<Raw, Command>;
  /** A Performer for a Run that restarted: it knows nothing but the stored handle. */
  fresh(handle: string | null): Performer<Raw, Command>;
}
