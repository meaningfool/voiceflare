/**
 * What a Gemini Live Run records of its provider and its media, beside the host's records: none
 * holds a participant's words or a prompt's text.
 *
 * Piece: providers/geminiLive
 * Implements: none
 */
import { Schema } from "effect";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** The fragments of a transcript that a message closed: when the first arrived, and how many. */
const closedFragments = Schema.optional(
  Schema.Struct({
    firstFragmentAt: count,
    fragmentCount: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
);

export const geminiLiveDiagnostics = Object.freeze({
  /**
   * The session opened: the model asked for and its resolved version, when Google names one, and
   * the voice and turn handling it was set up with.
   */
  "gemini_live.session_opened": Schema.Struct({
    model: Schema.String,
    version: Schema.NullOr(Schema.String),
    voiceName: Schema.String,
    activityHandling: Schema.String,
    endOfSpeechSensitivity: Schema.String,
    silenceDurationMs: count,
    languageCode: Schema.String,
  }),
  /** The session could not open, or ended without the Run asking. */
  "gemini_live.session_lost": Schema.Struct({ code: Schema.String, reason: Schema.String }),
  /**
   * One of Gemini's server messages, without its content: its top-level kinds and what it held, and
   * the fragments of the participant's and the agent's transcripts it closed, whose own messages
   * have no record (version 3).
   */
  "gemini_live.provider_message": Schema.Struct({
    kinds: Schema.Array(Schema.String),
    events: Schema.Array(Schema.String),
    turn: Schema.NullOr(count),
    inputFragments: closedFragments,
    outputFragments: closedFragments,
  }),
  /** The page reported an output played: how far after the playhead's end it said so. */
  "gemini_live.output_played": Schema.Struct({
    outputId: Schema.String,
    driftMs: Schema.NullOr(Schema.Finite),
  }),
  /** One model turn's account: its audio and the page frames it carried. */
  "gemini_live.turn_audio": Schema.Struct({
    turn: count,
    audioMs: Schema.Finite,
    chunkCount: count,
    outputId: Schema.NullOr(Schema.String),
  }),
});
