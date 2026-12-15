/**
 * The Performer's timers (D26), as an Effect `Schema` tagged union each Translate matches
 * exhaustively. A `Wait` bounds a procedure waiting for an acknowledgement: its expiry is a
 * provider failure (X8). A `PlaybackEnd` is not a wait: an execution that only knows when an
 * output should finish playing sets one, and its expiry is that output played. A `GateOpen` is not
 * a wait either: an execution that keeps the participant's audio from its provider while the
 * agent speaks sets one a cushion after the agent's output played, for the page's jitter buffer
 * to drain, and its expiry is the input gate opened again (`input_gate_opened`), named for the
 * output it followed. The clock delivers them unchanged and never interprets one (R11); they live
 * in memory with the Performer.
 *
 * Piece: executions/contract
 * Implements: D26, X8
 */
import { Schema } from "effect";

export const PerformerTimer = Schema.TaggedUnion({
  Wait: { procedureId: Schema.String, wait: Schema.String },
  PlaybackEnd: { outputId: Schema.String },
  GateOpen: { outputId: Schema.String },
});

export type PerformerTimer = typeof PerformerTimer.Type;

/** A Performer's timer as it is set and as the clock delivers it back. */
export type PerformerTimerValue = Readonly<{ id: string; body: PerformerTimer }>;
