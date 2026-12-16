/**
 * Gradium's speech-to-text and text-to-speech messages, as Cascade writes and reads them
 * (https://docs.gradium.ai/api-reference/endpoint/stt-websocket and
 * https://docs.gradium.ai/api-reference/endpoint/tts-websocket):
 *
 * - Each stream opens with its `setup`, `pcm_16000` in or `pcm_24000` out, the media profile's
 *   formats, and Gradium answers `ready`. Audio travels base64 in `audio` messages, both ways.
 * - Speech-to-text sends its committed words as `text`, and every 80 ms a `step` with the
 *   probability, at several horizons, that the speaker has stopped. A `flush` is answered by
 *   `flushed`, with its id, once the text it settled was sent.
 * - Text-to-speech sends the text it spoke as `text` with when it starts and stops in the
 *   stream's audio (`start_s`, `stop_s`, in seconds).
 * - Each side ends its stream with `end_of_stream`; an `error` names Gradium's code.
 *
 * Gradium's messages evolve independently of Runtime: each reader accepts the shapes of the types
 * it reads, ignores the fields it does not read and the types it does not read, such as `log` or
 * `end_text`, and refuses a message it reads in any other shape.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: none
 */
import { Option, Schema } from "effect";
import type {
  GradiumSpeechInputSettings,
  GradiumSpeechOutputSettings,
  GradiumVoice,
} from "./settings.ts";
import type { SpokenWord } from "./speech.ts";

/** The `voice_id` Gradium reads for each voice, as its catalog lists it. */
const gradiumVoiceIds = Object.freeze({
  Everly: "vjFyp2BcCyTlUmYb",
  Manon: "p1fSBpcmVWngBqVd",
} satisfies Readonly<Record<GradiumVoice, string>>);

/** The `setup` that opens a recognition stream: the model, 16 kHz PCM, the language, the delay. */
export function gradiumRecognitionSetup(settings: GradiumSpeechInputSettings, language: string) {
  return {
    type: "setup",
    model_name: settings.model,
    input_format: "pcm_16000",
    json_config: { language, delay_in_frames: settings.delayInFrames },
  };
}

/** The `setup` that opens a synthesis stream: the model, the voice's id and 24 kHz PCM. */
export function gradiumSynthesisSetup(settings: GradiumSpeechOutputSettings) {
  return {
    type: "setup",
    model_name: settings.model,
    voice_id: gradiumVoiceIds[settings.voice],
    output_format: "pcm_24000",
  };
}

/** One frame of the participant's audio, as Gradium reads it. */
export function gradiumAudio(pcm: Uint8Array) {
  let binary = "";

  for (let index = 0; index < pcm.length; index += 0x8000)
    binary += String.fromCharCode(...pcm.subarray(index, index + 0x8000));

  return { type: "audio", audio: btoa(binary) };
}

/** A message Cascade sends on a recognition stream. */
export type GradiumRecognitionRequest =
  | ReturnType<typeof gradiumRecognitionSetup>
  | ReturnType<typeof gradiumAudio>
  | Readonly<{ type: "flush"; flush_id: number }>
  | Readonly<{ type: "end_of_stream" }>;

/** A message Cascade sends on a synthesis stream. */
export type GradiumSynthesisRequest =
  | ReturnType<typeof gradiumSynthesisSetup>
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{ type: "end_of_stream" }>;

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);

  return bytes;
}

const toMs = (seconds: number) => Math.round(seconds * 1000);

/** Messages both streams read alike: `ready`, the server's `end_of_stream` and an `error`. */
const Ready = Schema.Struct({ type: Schema.Literal("ready") });
const EndOfStream = Schema.Struct({ type: Schema.Literal("end_of_stream") });
const ErrorMessage = Schema.Struct({
  type: Schema.Literal("error"),
  code: Schema.optional(Schema.NullOr(Schema.Finite)),
});

/** Any other type, which a reader ignores, as long as it is not one of the types it reads. */
const otherType = (read: readonly string[]) =>
  Schema.Struct({
    type: Schema.String.check(Schema.makeFilter((type) => !read.includes(type))),
  });

/** An `error`'s code, as Cascade names a Gradium failure: `gradium_<stream>_error_<code>`. */
const errorCode = (stream: "stt" | "tts", code: number | null | undefined) =>
  code === null || code === undefined
    ? `gradium_${stream}_error`
    : `gradium_${stream}_error_${String(code)}`;

const recognitionTypes = ["ready", "text", "step", "vad", "flushed", "end_of_stream", "error"];

const RecognitionMessage = Schema.Union([
  Ready,
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  // `vad` is the step's former name, which older servers send.
  Schema.Struct({
    type: Schema.Literals(["step", "vad"]),
    vad: Schema.Array(
      Schema.Struct({
        horizon_s: Schema.Finite,
        inactivity_prob: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
      }),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("flushed"), flush_id: Schema.Int }),
  EndOfStream,
  ErrorMessage,
  otherType(recognitionTypes),
]);

const decodeRecognition = Schema.decodeUnknownOption(Schema.fromJsonString(RecognitionMessage));

/** What one of Gradium's speech-to-text messages says. */
export type GradiumRecognitionRead =
  | Readonly<{ kind: "ready" }>
  | Readonly<{ kind: "text"; text: string }>
  /** The probability, at each horizon in seconds, that the speaker has stopped. */
  | Readonly<{ kind: "step"; inactivity: ReadonlyMap<number, number> }>
  | Readonly<{ kind: "flushed"; flushId: number }>
  | Readonly<{ kind: "finished" }>
  | Readonly<{ kind: "ignored" }>
  | Readonly<{ kind: "error"; code: string }>;

/** One of Gradium's speech-to-text messages, read once. */
export function readGradiumRecognitionMessage(data: unknown): GradiumRecognitionRead {
  return Option.match(decodeRecognition(data), {
    onNone: (): GradiumRecognitionRead => ({
      kind: "error",
      code: "gradium_stt_message_unreadable",
    }),
    onSome: (message): GradiumRecognitionRead => {
      if (!recognitionTypes.includes(message.type)) return { kind: "ignored" };

      if ("text" in message) return { kind: "text", text: message.text };

      if ("vad" in message)
        return {
          kind: "step",
          inactivity: new Map(message.vad.map((entry) => [entry.horizon_s, entry.inactivity_prob])),
        };

      if ("flush_id" in message) return { kind: "flushed", flushId: message.flush_id };

      if ("code" in message || message.type === "error")
        return { kind: "error", code: errorCode("stt", "code" in message ? message.code : null) };

      return message.type === "ready" ? { kind: "ready" } : { kind: "finished" };
    },
  });
}

/**
 * Cascade's rule for the end of the participant's turn on Gradium, which sends no end of turn of
 * its own: once the probability at the chosen horizon has exceeded the threshold on enough steps
 * in a row, the turn has ended, as Gradium's documentation suggests. A step at or under the
 * threshold, or without the horizon, starts the count again.
 */
export function gradiumTurnRule(
  settings: Pick<GradiumSpeechInputSettings, "turnHorizon" | "turnThreshold" | "turnSteps">,
) {
  let inactiveSteps = 0;

  return {
    /** Counts one step; true once enough steps in a row are over the threshold. */
    step(inactivity: ReadonlyMap<number, number>): boolean {
      const probability = inactivity.get(settings.turnHorizon);
      inactiveSteps =
        probability !== undefined && probability > settings.turnThreshold ? inactiveSteps + 1 : 0;

      return inactiveSteps >= settings.turnSteps;
    },
  };
}

const synthesisTypes = ["ready", "audio", "text", "end_of_stream", "error"];

const SynthesisMessage = Schema.Union([
  Ready,
  Schema.Struct({ type: Schema.Literal("audio"), audio: Schema.String.check(Schema.isBase64()) }),
  Schema.Struct({
    type: Schema.Literal("text"),
    text: Schema.String,
    start_s: Schema.Finite,
    stop_s: Schema.Finite,
  }),
  EndOfStream,
  ErrorMessage,
  otherType(synthesisTypes),
]);

const decodeSynthesis = Schema.decodeUnknownOption(Schema.fromJsonString(SynthesisMessage));

/** What one of Gradium's text-to-speech messages says. */
export type GradiumSynthesisRead =
  | Readonly<{ kind: "ready" }>
  | Readonly<{ kind: "audio"; pcm: Uint8Array }>
  /** Text it spoke, with when it starts and ends in the stream's audio; null when it has none. */
  | Readonly<{ kind: "spoken"; word: SpokenWord | null }>
  | Readonly<{ kind: "finished" }>
  | Readonly<{ kind: "ignored" }>
  | Readonly<{ kind: "error"; code: string }>;

/** One of Gradium's text-to-speech messages, read once. */
export function readGradiumSynthesisMessage(data: unknown): GradiumSynthesisRead {
  return Option.match(decodeSynthesis(data), {
    onNone: (): GradiumSynthesisRead => ({ kind: "error", code: "gradium_tts_message_unreadable" }),
    onSome: (message): GradiumSynthesisRead => {
      if (!synthesisTypes.includes(message.type)) return { kind: "ignored" };

      if ("audio" in message) return { kind: "audio", pcm: decodeBase64(message.audio) };

      if ("start_s" in message) {
        const text = message.text.trim();

        return {
          kind: "spoken",
          word:
            text === ""
              ? null
              : { text, startMs: toMs(message.start_s), endMs: toMs(message.stop_s) },
        };
      }

      if ("code" in message || message.type === "error")
        return { kind: "error", code: errorCode("tts", "code" in message ? message.code : null) };

      return message.type === "ready" ? { kind: "ready" } : { kind: "finished" };
    },
  });
}

/** Where text received so far may be cut so that only whole words go: after its last space. */
export function wholeWordsEnd(text: string): number {
  const match = /\s(?=\S*$)/u.exec(text);

  return match === null ? 0 : match.index + 1;
}
