import { Schema } from "effect";
import { gateTestOptionsDiagnostics } from "../../shared/contracts/gateTestOptions.ts";

const cascade = {
  source: Schema.Literal("cascade_execution"),
  provider: Schema.Literal("cascade"),
};

const output = { ...cascade, outputId: Schema.String };

const opportunity = { ...cascade, opportunityId: Schema.String };

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * The Cascade kit's Runtime records of each interviewer output and listening opportunity.
 * Synthesis, server delivery and browser playback are distinct observations: these record the
 * first two only. The usage records are Cascade's account of its provider usage per output and
 * opportunity, which it also reports as usage entries for the published result.
 */
export const cascadeDiagnostics = Object.freeze({
  "cascade.media_attached": Schema.Struct(cascade),
  "cascade.media_detached": Schema.Struct({ ...cascade, reason: Schema.String }),
  /**
   * An output opened to the browser, and what it says: the model's reply, a given sentence,
   * such as the closing's, which no model is asked for, or the Gate's supplied reply, a tool
   * call without speech that no model is asked for either.
   */
  "cascade.output_started": Schema.Struct({
    ...output,
    says: Schema.Literals(["reply", "sentence", "supplied"]),
  }),
  ...gateTestOptionsDiagnostics,
  /** The speech-output provider finished synthesizing the output. */
  "cascade.output_synthesized": Schema.Struct({ ...output, chunkCount: count }),
  /** The media session delivered the output's explicit end after its last chunk. */
  "cascade.output_delivered": Schema.Struct({ ...output, chunkCount: count }),
  "cascade.output_cancelled": Schema.Struct({ ...output, chunkCount: count }),
  /**
   * A conversing phase entered during the conversation cut the output that moved to it: its
   * delivery stopped (`delivered: false`), or, its end already delivered, the browser was told
   * to stop playing it (`delivered: true`).
   */
  "cascade.output_cut": Schema.Struct({ ...output, delivered: Schema.Boolean }),
  /**
   * The output failed with a provider or media failure. A provider's refusal also names its
   * reason, such as Cerebras's `queue_exceeded`, and the attempts made.
   */
  "cascade.output_failed": Schema.Struct({
    ...output,
    code: Schema.String,
    refusal: Schema.optional(Schema.String),
    attempts: Schema.optional(positive),
  }),
  /** A listening opportunity opened after the named output's delivery. */
  "cascade.listening_opened": Schema.Struct({
    ...opportunity,
    afterOutputId: Schema.NullOr(Schema.String),
  }),
  /**
   * The opportunity closed: the chunks it forwarded to speech input, and the chunks the media
   * session has discarded so far because they named no open opportunity.
   */
  "cascade.listening_closed": Schema.Struct({
    ...opportunity,
    acceptedChunks: count,
    discardedChunks: count,
  }),
  /** Speech input ended a turn without recognized text; no turn was admitted. */
  "cascade.turn_ignored": Schema.Struct({ ...opportunity, reason: Schema.Literal("empty") }),
  /** One participant turn was admitted; its text is in the transcript, not here. */
  "cascade.turn_admitted": Schema.Struct({
    ...opportunity,
    itemId: Schema.String,
    characters: positive,
  }),
  /**
   * Input closed while the opportunity was open, and speech input settled what it had heard:
   * the final input's item and length, or no item when nothing was recognized.
   */
  "cascade.input_settled": Schema.Struct({
    ...opportunity,
    itemId: Schema.NullOr(Schema.String),
    characters: count,
  }),
  /**
   * One output item the model completed in an output's response, in order: its type and, for a
   * message, the length of its text. Evidence of what the model produced, apart from the text
   * the session submitted for synthesis.
   */
  "cascade.model_output_item": Schema.Struct({
    ...output,
    itemType: Schema.String,
    characters: Schema.NullOr(count),
  }),
  /**
   * The model's provider refused one attempt of an output's response before any of it streamed,
   * and is asked again after the wait: the refusal, the attempt refused, counted from 1, and the
   * wait.
   */
  "cascade.model_retry": Schema.Struct({
    ...output,
    refusal: Schema.String,
    attempt: positive,
    waitMs: count,
  }),
  /** The model's account of one output's response: the model that answered and its tokens. */
  "cascade.model_usage": Schema.Struct({
    ...output,
    model: Schema.String,
    inputTokens: count,
    outputTokens: count,
  }),
  /** The text one output gave speech synthesis, and the audio delivered for it. */
  "cascade.speech_output_usage": Schema.Struct({ ...output, characters: count, audioMs: count }),
  /** The participant audio one opportunity forwarded to speech input. */
  "cascade.speech_input_usage": Schema.Struct({ ...opportunity, audioMs: count }),
  /**
   * This Runtime instance does not hold the Run's recorded session, as after a restart: its
   * media and provider work are gone and nothing resumes them.
   */
  "cascade.session_lost": Schema.Struct({ ...cascade, sessionId: Schema.String }),
  "cascade.input_failed": Schema.Struct({ ...cascade, code: Schema.String }),
});
