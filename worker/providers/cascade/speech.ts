/**
 * What Cascade's speech providers give its driver, whichever provider runs a part: a recognition
 * stream, which hears the participant, and a synthesis stream, which speaks one output. Soniox's
 * and Gradium's adapters each read their own wire into these pieces and words
 * (`sonioxSpeechInput.ts`, `gradiumSpeechInput.ts`, `sonioxSpeechOutput.ts`,
 * `gradiumSpeechOutput.ts`); the driver reads nothing of a provider's own.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: none
 */

/** One piece of what a recognition stream heard, in order. */
export type RecognitionPiece =
  /** Final words of the participant's turn, each joined to the turn's words as it comes. */
  | Readonly<{ kind: "final"; text: string }>
  /** What the provider hears so far and may still revise. */
  | Readonly<{ kind: "provisional"; text: string }>
  /** The participant's turn ended, as the provider decides it. */
  | Readonly<{ kind: "endpoint" }>
  /** The audio sent before a finalization is final. */
  | Readonly<{ kind: "finalized" }>;

/** What a recognition stream tells its owner. */
export type RecognitionListener = Readonly<{
  /** One message's pieces, in order. */
  heard: (pieces: readonly RecognitionPiece[]) => void;
  /**
   * The stream ended without its owner asking: its code and reason, never the provider's own
   * words.
   */
  lost: (code: string, reason: string) => void;
}>;

/** An open recognition stream. */
export type RecognitionLink = Readonly<{
  /** Sends one frame of the participant's 16 kHz PCM; false when the stream cannot take it. */
  send: (pcm: Uint8Array) => boolean;
  /** Asks the provider to settle the audio sent so far; a `finalized` piece answers it. */
  finalize: () => boolean;
  /** Ends the stream for good: nothing is reported after this. */
  close: () => void;
}>;

/** A word of an output's audio: its text, and when it starts and ends there, in milliseconds. */
export type SpokenWord = Readonly<{ text: string; startMs: number; endMs: number }>;

/** What a synthesis stream tells its owner. */
export type SynthesisListener = Readonly<{
  /** A stretch of the output's 24 kHz PCM16, whole samples. */
  audio: (pcm: Uint8Array) => void;
  /** Words whose timestamps are now whole, in order. */
  words: (words: readonly SpokenWord[]) => void;
  /** All of the output's audio arrived, and the stream completed. */
  ended: () => void;
  /**
   * The stream ended without its owner asking: its code and reason, never the provider's own
   * words.
   */
  lost: (code: string, reason: string) => void;
}>;

/** An open synthesis stream. */
export type SynthesisLink = Readonly<{
  /** Sends a piece of the output's text. */
  text: (piece: string) => boolean;
  /** The output's text is complete. */
  end: () => boolean;
  /** Stops the stream at the provider and closes it: nothing is reported after this. */
  cancel: () => void;
}>;
