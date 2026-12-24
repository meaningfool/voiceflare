/**
 * What Cascade's driver delivers to the inbox and what Carry out sends it (`driver.ts`). The
 * driver holds the Run's media session (`worker/media/mediaSession.ts`) and its providers' work:
 * the recognition stream that hears the participant, each output's model reply and its speech.
 * Audio never enters the inbox: the page's frames go to the recognition stream, and each output's
 * speech goes to the page, as they arrive. Only what the providers say besides, and where the
 * audio stands, becomes a message:
 *
 * - The participant's speech: its first word heard, the turn's words at its end, and the words a
 *   finalization settled.
 * - A reply: its first event, its first text, its tool calls, and its whole text with the model's
 *   account at its end. The text itself goes from the model to the speech as it streams.
 * - An output's speech: when its first frame plays by the playhead, the words it says with when
 *   each starts and ends in its audio, and, at its end, how much audio it had and when the
 *   playhead says it ends playing.
 * - Each provider operation's usage once it settled, and a provider's operation lost.
 * - An observation's start, which will report the decision model's usage, its answers, typed under
 *   the names of the questions it asked, or its failure; Carry out may cancel it first, and then
 *   nothing it reports is read but its usage, which settles once whichever way it stops.
 * - Each Ending operation Carry out sends is answered: at once, but for settling the last answer,
 *   which waits for the recognition stream's finalization.
 *
 * Piece: executions/cascade
 * Implements: none
 */
import type { ObservationAnswers } from "../contract/events.ts";
import type { ObservationQuestions } from "../contract/moves.ts";
import type { UsageReading } from "../contract/usage.ts";

/** One turn of the conversation the model reads: the agent's words, or the participant's. */
export type CascadeTurn = Readonly<{ role: "agent" | "participant"; text: string }>;

/** What a reply asks the model: the instructions as written, the conversation, the tools. */
export type ReplyRequest = Readonly<{
  instructions: string;
  history: readonly CascadeTurn[];
  tools: readonly Readonly<{ name: string; description: string }>[];
}>;

/**
 * What an observation asks the decision model, silently: the instructions as written, the active
 * step's conversation, each participant turn on its own, and the typed questions, by name.
 */
type ObservationRequest = Readonly<{
  instructions: string;
  history: readonly CascadeTurn[];
  questions: ObservationQuestions;
}>;

/** A word of an output's speech, timed from its audio's start, in milliseconds. */
export type SpokenWord = Readonly<{ text: string; startMs: number; endMs: number }>;

export type CascadeCommand =
  /**
   * A fresh recognition stream hears the participant from now on, replacing any: the page's audio
   * is held while it opens, then sent in order. The first also marks the Run live at the page.
   */
  | Readonly<{ op: "listen" }>
  /** The recognition stream closes: the page's audio reaches no provider. */
  | Readonly<{ op: "deafen" }>
  /** The page's audio is no longer sent, and the recognition stream stays open to be settled. */
  | Readonly<{ op: "hold" }>
  /** The model replies, and its words are spoken as this output, which the page starts. */
  | Readonly<{ op: "respond"; outputId: string; request: ReplyRequest }>
  /** The sentence is spoken as this output, word for word, with no model. */
  | Readonly<{ op: "say"; outputId: string; text: string }>
  /** The output's audio is all sent: the page lets it play to its end. */
  | Readonly<{ op: "end_output"; outputId: string }>
  /** The output stops wherever it got: its reply and speech end, and the page clears it. */
  | Readonly<{ op: "cancel_output"; outputId: string }>
  /** The decision model answers the questions, silently: no output, nothing the page plays. */
  | Readonly<{ op: "observe"; observationId: string; request: ObservationRequest }>
  /** The observation stops wherever it got, and nothing it reports is read. */
  | Readonly<{ op: "cancel_observation"; observationId: string }>
  /** One of Ending's operations, which the driver carries out and answers. */
  | Readonly<{
      op: "ending";
      directiveId: string;
      operation:
        | "cancel_reply"
        | "stop_output"
        | "settle_last_answer"
        | "discard_later_input"
        | "release_session";
      outputId: string | null;
    }>;

/**
 * The part of Cascade a lost operation was: the recognition, the model or the speech. An
 * observation the decision model could not answer is its failure (`observation.failed`).
 */
export type CascadePart = "speech_input" | "language_model" | "speech_output";

export type CascadeRaw =
  /** The page attached: the Run's media can flow. */
  | Readonly<{ type: "session.ready"; sessionId: string }>
  /** A provider's operation could not start, or ended without the Run asking. */
  | Readonly<{ type: "provider.lost"; part: CascadePart; code: string }>
  /** The recognition stream heard the participant's first word of a turn. */
  | Readonly<{ type: "input.started" }>
  /** The recognition stream took the participant's turn as ended, with its words. */
  | Readonly<{ type: "input.ended"; text: string }>
  /**
   * The finalization settling the last answer came back with the words it settled; null when no
   * recognition stream could settle it.
   */
  | Readonly<{ type: "input.finalized"; directiveId: string; text: string | null }>
  /** The model started the output's reply. */
  | Readonly<{ type: "reply.started"; outputId: string }>
  /** The model's first text of the output's reply. */
  | Readonly<{ type: "reply.text"; outputId: string }>
  | Readonly<{ type: "reply.tool_call"; outputId: string; callId: string; name: string }>
  /**
   * The output's reply is complete: its whole text, the model's account of it and its output
   * tokens.
   */
  | Readonly<{
      type: "reply.completed";
      outputId: string;
      text: string;
      usage: UsageReading;
      outputTokens: number | null;
    }>
  /** The output's first audio frame was written: it starts playing at `startsAt`. */
  | Readonly<{ type: "speech.audio"; outputId: string; startsAt: number }>
  /** Words of the output's speech, timed from its audio's start. */
  | Readonly<{ type: "speech.words"; outputId: string; words: readonly SpokenWord[] }>
  /**
   * The output's speech is complete: its audio ends playing at `playbackEndsAt`, null when it had
   * none the page played, with what the speech used.
   */
  | Readonly<{
      type: "speech.ended";
      outputId: string;
      playbackEndsAt: number | null;
      usage: UsageReading;
    }>
  /**
   * An operation's usage once it settled: a recognition stream, a reply or speech cut short, or an
   * observation, answered or not.
   */
  | Readonly<{
      type: "usage";
      componentRole: "speech_to_text" | "language_model" | "decision_model" | "text_to_speech";
      key: string;
      usage: UsageReading;
    }>
  /** The decision model was asked the observation: its usage will settle under its id. */
  | Readonly<{ type: "observation.started"; observationId: string }>
  /** The decision model answered the observation: each question's typed answer, by its name. */
  | Readonly<{
      type: "observation.completed";
      observationId: string;
      answers: ObservationAnswers;
    }>
  /** The observation could not be answered. */
  | Readonly<{ type: "observation.failed"; observationId: string; code: string }>
  /** The driver carried out one of Ending's operations. */
  | Readonly<{ type: "ending.answered"; directiveId: string }>;
