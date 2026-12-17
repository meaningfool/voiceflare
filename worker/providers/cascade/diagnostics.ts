/**
 * What a Cascade Run records of its providers and its media, beside the host's records: none
 * holds a participant's words or a prompt's text.
 *
 * Piece: providers/cascade
 * Implements: none
 */
import { Schema } from "effect";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const part = Schema.Literals(["speech_input", "language_model", "speech_output"]);

export const cascadeDiagnostics = Object.freeze({
  /** The Run's providers, as its Start chose them, and its language. */
  "cascade.session_opened": Schema.Struct({
    speechInput: Schema.String,
    languageModel: Schema.String,
    reasoningEffort: Schema.String,
    speechOutput: Schema.String,
    voice: Schema.String,
    language: Schema.String,
  }),
  /** A recognition stream opened, the page's audio buffered while it opened. */
  "cascade.recognition_opened": Schema.Struct({ stream: count, bufferedMs: Schema.Finite }),
  /** A recognition stream closed, with the audio it was sent. */
  "cascade.recognition_closed": Schema.Struct({ stream: count, audioMs: Schema.Finite }),
  /**
   * A provider's operation could not start, or ended without the Run asking: its reason is
   * Runtime's own, never the provider's words.
   */
  "cascade.provider_lost": Schema.Struct({
    part,
    outputId: Schema.NullOr(Schema.String),
    code: Schema.String,
    reason: Schema.String,
  }),
  /** Cerebras refused a reply's attempt for capacity, asked again after the wait. */
  "cascade.model_retry": Schema.Struct({
    outputId: Schema.String,
    refusal: Schema.String,
    attempt: count,
    waitMs: Schema.Finite,
  }),
  /** One output's synthesized audio, once it ended: how long, the frames and the words timed. */
  "cascade.output_audio": Schema.Struct({
    outputId: Schema.String,
    audioMs: Schema.Finite,
    chunkCount: count,
    words: count,
  }),
  /** The page reported an output played: how far after the playhead's end it said so. */
  "cascade.output_played": Schema.Struct({
    outputId: Schema.String,
    driftMs: Schema.NullOr(Schema.Finite),
  }),
});
