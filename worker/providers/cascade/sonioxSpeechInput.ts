/**
 * Soniox real-time speech-to-text (`wss://stt-rt.soniox.com/transcribe-websocket`) as Cascade's
 * speech input. Each recognition stream is one connection: the key in its upgrade's header, then
 * its configuration as the first message, then the participant's 16 kHz PCM as binary frames.
 *
 * - The configuration names the model, the audio format, `pcm_s16le` as Soniox spells it
 *   (`ws-media-v1` names it `pcm16le`), its rate and channels, the Run's language as the one
 *   language hint, and endpoint detection with the session's turn-detection settings.
 * - Each message's tokens are read in order: final tokens are the turn's words, and the current
 *   non-final ones what Soniox hears so far; the final `<end>` token ends the participant's turn,
 *   and `<fin>` answers a `finalize`, once the audio sent before it is final.
 * - `finalize` asks Soniox to settle the audio sent so far; `close` ends the stream with an empty
 *   text frame and closes the connection.
 * - An error message, a message that does not read, a close or an error the owner did not ask for
 *   is the stream lost, reported once.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: Soniox's speech-to-text WebSocket.
 */
import { Effect, Option, Schema } from "effect";
import type { SonioxSpeechInputSettings } from "./settings.ts";
import {
  closeOf,
  closeSocket,
  sendOn,
  upgradeSocket,
  type Opening,
  type ProviderSocket,
} from "./socket.ts";

export const sonioxSpeechInputUrl = "https://stt-rt.soniox.com/transcribe-websocket";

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

/** What a recognition stream tells its owner. */
export type RecognitionListener = Readonly<{
  /** One message's pieces, in order. */
  heard: (pieces: readonly RecognitionPiece[]) => void;
  /** The stream ended without its owner asking: its code and reason. */
  lost: (code: string, reason: string) => void;
}>;

/** An open recognition stream. */
export type RecognitionLink = Readonly<{
  /** Sends one frame of the participant's 16 kHz PCM; false when the stream cannot take it. */
  send: (pcm: Uint8Array) => boolean;
  /** Asks Soniox to settle the audio sent so far; `<fin>` answers it. */
  finalize: () => boolean;
  /** Ends the stream for good: nothing is reported after this. */
  close: () => void;
}>;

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
export type RecognitionRead =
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

/** Wraps an accepted socket as a recognition stream reporting to `listener`. */
function recognitionOver(socket: ProviderSocket, listener: RecognitionListener): RecognitionLink {
  let released = false;
  let lost = false;

  const lose = (code: string, reason: string) => {
    if (released || lost) return;
    lost = true;
    listener.lost(code, reason);
    closeSocket(socket, "recognition_lost");
  };

  socket.addEventListener("message", (event) => {
    if (released || lost) return;
    const read = readRecognitionMessage(event.data);

    if (!read.ok) return lose(read.code, "");

    if (read.pieces.length > 0) listener.heard(read.pieces);

    if (read.finished) lose("soniox_finished", "");
  });
  socket.addEventListener("close", (event) => {
    const { code, reason } = closeOf(event);
    lose(`soniox_closed_${String(code)}`, reason);
  });
  socket.addEventListener("error", () => lose("soniox_socket_error", ""));

  return {
    send: (pcm) => !released && !lost && sendOn(socket, pcm.slice().buffer),
    finalize: () => !released && !lost && sendOn(socket, JSON.stringify({ type: "finalize" })),
    close: () => {
      if (released) return;
      released = true;
      // An empty text frame ends the stream; nothing after it is read.
      sendOn(socket, "");
      closeSocket(socket, "recognition_released");
    },
  };
}

/**
 * Opens a recognition stream on Soniox with the session's settings in the Run's language, by
 * `deadlineAt`, through `transport`.
 */
export function openSonioxRecognition(
  transport: typeof fetch,
  input: Readonly<{
    apiKey: string;
    settings: SonioxSpeechInputSettings;
    language: string;
    deadlineAt: number;
    listener: RecognitionListener;
  }>,
): Effect.Effect<Opening<RecognitionLink>> {
  return Effect.map(
    upgradeSocket({
      transport,
      url: sonioxSpeechInputUrl,
      apiKey: input.apiKey,
      deadlineAt: input.deadlineAt,
      prefix: "soniox_stt",
    }),
    (opening): Opening<RecognitionLink> => {
      if (!opening.ok) return opening;
      const socket = opening.link;
      const configuration = sonioxRecognitionConfiguration(input.settings, input.language);

      if (!sendOn(socket, JSON.stringify(configuration))) {
        closeSocket(socket, "recognition_unconfigured");

        return { ok: false, code: "soniox_stt_configuration_failed", status: null };
      }

      return { ok: true, link: recognitionOver(socket, input.listener) };
    },
  );
}
