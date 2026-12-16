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
import { Effect } from "effect";
import type { SonioxSpeechInputSettings } from "./settings.ts";
import {
  closeOf,
  closeSocket,
  sendOn,
  upgradeSocket,
  type Opening,
  type ProviderSocket,
} from "./socket.ts";
import {
  readRecognitionMessage,
  sonioxRecognitionConfiguration,
  type RecognitionPiece,
} from "./sonioxWire.ts";

const sonioxSpeechInputUrl = "https://stt-rt.soniox.com/transcribe-websocket";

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
