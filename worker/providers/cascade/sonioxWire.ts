/**
 * Soniox's real-time speech-to-text and text-to-speech messages, as Cascade writes and reads them:
 * each stream's configuration, `pcm_s16le` as Soniox spells it (`ws-media-v1` names it
 * `pcm16le`); the recognition stream's tokens read in order, final words, what Soniox hears so
 * far, the end of a turn (`<end>`) and a finalization (`<fin>`); and the speech stream's audio
 * with its character timestamps, grouped into words, and its termination. Soniox's messages
 * evolve independently of Runtime: each reader accepts a finite list of shapes, ignores the fields
 * it does not read, and refuses anything else.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: none
 */
import { Option, Schema } from "effect";
import type { SonioxSpeechInputSettings, SonioxSpeechOutputSettings } from "./settings.ts";

/** One piece of what Soniox heard, in order. */
export type RecognitionPiece =
  /** Final words of the participant's turn. */
  | Readonly<{ kind: "final"; text: string }>
  /** What Soniox hears so far and may still revise: the message's non-final words. */
  | Readonly<{ kind: "provisional"; text: string }>
  /** The participant's turn ended (`<end>`). */
  | Readonly<{ kind: "endpoint" }>
  /** The audio sent before a `finalize` is final (`<fin>`). */
  | Readonly<{ kind: "finalized" }>;

/** The configuration message that opens a recognition stream. */
export function sonioxRecognitionConfiguration(
  settings: SonioxSpeechInputSettings,
  language: string,
) {
  return {
    model: settings.model,
    audio_format: "pcm_s16le",
    sample_rate: 16_000,
    num_channels: 1,
    language_hints: [language],
    enable_endpoint_detection: true,
    endpoint_sensitivity: settings.endpointSensitivity,
    max_endpoint_delay_ms: settings.maxEndpointDelayMs,
    endpoint_latency_adjustment_level: settings.endpointLatencyAdjustmentLevel,
  };
}

/** Soniox marks the end of a turn and a finalization with these final tokens. */
const endToken = "<end>";
const finalizedToken = "<fin>";

/**
 * Soniox's speech-to-text messages, which evolve independently of Runtime: tokens, with whether
 * the stream finished, or an error. Fields the adapter does not read are ignored.
 */
const RecognitionMessage = Schema.Union([
  Schema.Struct({ error_type: Schema.NonEmptyString }),
  Schema.Struct({
    tokens: Schema.Array(Schema.Struct({ text: Schema.String, is_final: Schema.Boolean })),
    finished: Schema.optional(Schema.Boolean),
  }),
]);

const decodeRecognition = Schema.decodeUnknownOption(Schema.fromJsonString(RecognitionMessage));

/** What one of Soniox's messages says: its pieces and whether the stream finished, or its error. */
type RecognitionRead =
  | Readonly<{ ok: true; pieces: readonly RecognitionPiece[]; finished: boolean }>
  | Readonly<{ ok: false; code: string }>;

/** One of Soniox's messages, read once. */
export function readRecognitionMessage(data: unknown): RecognitionRead {
  return Option.match(decodeRecognition(data), {
    onNone: () => ({ ok: false, code: "soniox_message_unreadable" }),
    onSome: (message): RecognitionRead => {
      if ("error_type" in message) return { ok: false, code: `soniox_${message.error_type}` };
      const pieces: RecognitionPiece[] = [];
      let final = "";
      let provisional = "";

      const flush = () => {
        if (final !== "") pieces.push({ kind: "final", text: final });
        final = "";
      };

      for (const token of message.tokens) {
        if (!token.is_final) provisional += token.text;
        else if (token.text === endToken) {
          flush();
          pieces.push({ kind: "endpoint" });
        } else if (token.text === finalizedToken) {
          flush();
          pieces.push({ kind: "finalized" });
        } else final += token.text;
      }

      flush();

      if (provisional !== "") pieces.push({ kind: "provisional", text: provisional });

      return { ok: true, pieces, finished: message.finished === true };
    },
  });
}

/** A word of an output's audio: its text, and when it starts and ends there, in milliseconds. */
export type SpokenWord = Readonly<{ text: string; startMs: number; endMs: number }>;

/** Each stream's id on its connection: one stream per connection. */
export const synthesisStreamId = "cascade-output";

/** A message the adapter sends on its stream: its configuration, or a piece of its text. */
export type SynthesisRequest =
  | ReturnType<typeof sonioxSynthesisConfiguration>
  | Readonly<{ stream_id: string; text: string; text_end: boolean }>;

/** The configuration that opens a synthesis stream, sent with its first text. */
export function sonioxSynthesisConfiguration(
  settings: SonioxSpeechOutputSettings,
  language: string,
) {
  return {
    stream_id: synthesisStreamId,
    model: settings.model,
    language,
    voice: settings.voice,
    audio_format: "pcm_s16le",
    sample_rate: 24_000,
    return_timestamps: true,
  };
}

const Timestamps = Schema.Struct({
  characters: Schema.Array(Schema.String),
  character_start_times_seconds: Schema.Array(Schema.Finite),
  character_end_times_seconds: Schema.Array(Schema.Finite),
});

/**
 * Soniox's text-to-speech messages, which evolve independently of Runtime: an error, audio with
 * its end flag and timestamps, or the stream's termination. Fields the adapter does not read are
 * ignored.
 */
const SynthesisMessage = Schema.Union([
  Schema.Struct({
    stream_id: Schema.optional(Schema.NullOr(Schema.String)),
    error_type: Schema.NonEmptyString,
  }),
  // Before audio, whose every field but the stream's is optional: a termination is no audio.
  Schema.Struct({ stream_id: Schema.String, terminated: Schema.Literal(true) }),
  Schema.Struct({
    stream_id: Schema.String,
    // The stream's end may come with no audio of its own.
    audio: Schema.optional(Schema.String.check(Schema.isBase64())),
    audio_end: Schema.optional(Schema.Boolean),
    timestamps: Schema.optional(Timestamps),
  }),
]);

const decodeSynthesis = Schema.decodeUnknownOption(Schema.fromJsonString(SynthesisMessage));

/** A character of the output's audio, timed. */
type TimedCharacter = Readonly<{ character: string; startMs: number; endMs: number }>;

/** What one of Soniox's messages says. */
type SynthesisRead =
  | Readonly<{
      kind: "audio";
      streamId: string;
      pcm: Uint8Array;
      end: boolean;
      characters: readonly TimedCharacter[];
    }>
  | Readonly<{ kind: "terminated"; streamId: string }>
  | Readonly<{ kind: "error"; code: string }>;

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);

  return bytes;
}

const toMs = (seconds: number) => Math.round(seconds * 1000);

/** One of Soniox's messages, read once. */
export function readSynthesisMessage(data: unknown): SynthesisRead {
  return Option.match(decodeSynthesis(data), {
    onNone: (): SynthesisRead => ({ kind: "error", code: "soniox_message_unreadable" }),
    onSome: (message): SynthesisRead => {
      if ("error_type" in message) return { kind: "error", code: `soniox_${message.error_type}` };

      if ("terminated" in message) return { kind: "terminated", streamId: message.stream_id };
      const timestamps = message.timestamps;

      const characters =
        timestamps === undefined
          ? []
          : timestamps.characters.flatMap((character, index) => {
              const start = timestamps.character_start_times_seconds[index];
              const end = timestamps.character_end_times_seconds[index];

              return start === undefined || end === undefined
                ? []
                : [{ character, startMs: toMs(start), endMs: toMs(end) }];
            });

      return {
        kind: "audio",
        streamId: message.stream_id,
        pcm: decodeBase64(message.audio ?? ""),
        end: message.audio_end === true,
        characters,
      };
    },
  });
}

/**
 * Groups timed characters into words: a word ends at whitespace, and what follows its last
 * whitespace stays open until more characters come, or the stream ends (`flush`).
 */
export function wordGrouper() {
  let open: { text: string; startMs: number; endMs: number } | null = null;

  return {
    add(characters: readonly TimedCharacter[]): readonly SpokenWord[] {
      const words: SpokenWord[] = [];

      for (const { character, startMs, endMs } of characters) {
        if (character.trim() === "") {
          if (open !== null) words.push(open);
          open = null;
          continue;
        }

        if (open === null) open = { text: character, startMs, endMs };
        else {
          open.text += character;
          open.endMs = Math.max(open.endMs, endMs);
        }
      }

      return words;
    },
    flush(): readonly SpokenWord[] {
      const last = open;
      open = null;

      return last === null ? [] : [last];
    },
  };
}
