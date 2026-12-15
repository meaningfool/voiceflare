/**
 * Soniox real-time text-to-speech (`wss://tts-rt.soniox.com/tts-websocket`) as Cascade's speech
 * output. Each output is one synthesis stream on a connection of its own: the key in its upgrade's
 * header, the stream's configuration with its first text, then each piece of text as the model
 * produces it, and `text_end` once its text is complete.
 *
 * - The configuration names the model, the voice, the Run's language, the audio format,
 *   `pcm_s16le` at 24 kHz, and asks for timestamps (`return_timestamps`).
 * - Audio arrives as base64 PCM in the stream's messages until `audio_end`, and the stream is
 *   complete at `terminated`. A sample split across two messages is joined.
 * - Timestamps come per character, in seconds from the stream's start, on the audio messages:
 *   they are grouped into words, each ending at whitespace or at the stream's end, with when it
 *   starts and ends in the stream's audio, in milliseconds.
 * - `cancel` stops the stream at Soniox and closes the connection: no later audio is delivered.
 * - An error message, a message that does not read or names another stream, audio after its end,
 *   and a close or an error before the stream completed are the stream lost, reported once.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: Soniox's text-to-speech WebSocket.
 */
import { Effect } from "effect";
import type { SonioxSpeechOutputSettings } from "./settings.ts";
import {
  closeOf,
  closeSocket,
  sendOn,
  upgradeSocket,
  type Opening,
  type ProviderSocket,
} from "./socket.ts";
import {
  readSynthesisMessage,
  sonioxSynthesisConfiguration,
  synthesisStreamId,
  wordGrouper,
  type SpokenWord,
  type SynthesisRequest,
} from "./sonioxWire.ts";

const sonioxSpeechOutputUrl = "https://tts-rt.soniox.com/tts-websocket";

/** What a synthesis stream tells its owner. */
export type SynthesisListener = Readonly<{
  /** A stretch of the output's 24 kHz PCM16, whole samples. */
  audio: (pcm: Uint8Array) => void;
  /** Words whose timestamps are now whole, in order. */
  words: (words: readonly SpokenWord[]) => void;
  /** All of the output's audio arrived, and the stream completed. */
  ended: () => void;
  /** The stream ended without its owner asking: its code and reason. */
  lost: (code: string, reason: string) => void;
}>;

/** An open synthesis stream. */
export type SynthesisLink = Readonly<{
  /** Sends a piece of the output's text, opening the stream with the first. */
  text: (piece: string) => boolean;
  /** The output's text is complete. */
  end: () => boolean;
  /** Stops the stream at Soniox and closes it: nothing is reported after this. */
  cancel: () => void;
}>;

/** Wraps an accepted socket as a synthesis stream reporting to `listener`. */
function synthesisOver(
  socket: ProviderSocket,
  configuration: ReturnType<typeof sonioxSynthesisConfiguration>,
  listener: SynthesisListener,
): SynthesisLink {
  let configured = false;
  let textEnded = false;
  let audioEnded = false;
  /** The stream completed, was lost, or was cancelled: nothing more is reported. */
  let settled = false;
  // PCM samples are two bytes; a message's audio can split one.
  let carry: Uint8Array | null = null;
  const grouper = wordGrouper();

  const lose = (code: string, reason: string) => {
    if (settled) return;
    settled = true;
    listener.lost(code, reason);
    closeSocket(socket, "synthesis_lost");
  };

  const send = (message: SynthesisRequest) => {
    if (settled) return false;

    if (sendOn(socket, JSON.stringify(message))) return true;
    lose("soniox_tts_send_failed", "");

    return false;
  };

  socket.addEventListener("message", (event) => {
    if (settled) return;
    const read = readSynthesisMessage(event.data);

    if (read.kind === "error") return lose(read.code, "");

    if (read.streamId !== synthesisStreamId) return lose("soniox_tts_stream_unknown", "");

    if (read.kind === "terminated") {
      if (!textEnded || !audioEnded) return lose("soniox_tts_stream_terminated", "");
      settled = true;
      const last = grouper.flush();

      if (last.length > 0) listener.words(last);
      listener.ended();
      closeSocket(socket, "synthesis_complete");

      return;
    }

    if (audioEnded) return lose("soniox_tts_audio_after_end", "");
    audioEnded = read.end;
    let pcm = read.pcm;

    if (carry !== null) {
      const joined = new Uint8Array(carry.length + pcm.length);
      joined.set(carry);
      joined.set(pcm, carry.length);
      pcm = joined;
      carry = null;
    }

    if (pcm.length % 2 === 1) {
      carry = pcm.slice(-1);
      pcm = pcm.subarray(0, -1);
    }

    if (pcm.length > 0) listener.audio(pcm);
    const words = grouper.add(read.characters);

    if (words.length > 0) listener.words(words);
  });
  socket.addEventListener("close", (event) => {
    const { code, reason } = closeOf(event);
    lose(`soniox_tts_closed_${String(code)}`, reason);
  });
  socket.addEventListener("error", () => lose("soniox_tts_socket_error", ""));

  return {
    text: (piece) => {
      if (textEnded || piece === "") return !settled;

      if (!configured) {
        configured = true;

        if (!send(configuration)) return false;
      }

      return send({ stream_id: synthesisStreamId, text: piece, text_end: false });
    },
    end: () => {
      if (textEnded) return !settled;
      textEnded = true;

      // A stream given no text synthesizes nothing: it completes at once.
      if (!configured) {
        if (settled) return false;
        settled = true;
        listener.ended();
        closeSocket(socket, "synthesis_empty");

        return true;
      }

      return send({ stream_id: synthesisStreamId, text: "", text_end: true });
    },
    cancel: () => {
      if (settled) return;
      settled = true;

      if (configured)
        sendOn(socket, JSON.stringify({ stream_id: synthesisStreamId, cancel: true }));
      closeSocket(socket, "synthesis_cancelled");
    },
  };
}

/**
 * Opens a synthesis stream's connection on Soniox with the session's settings in the Run's
 * language, by `deadlineAt`, through `transport`.
 */
export function openSonioxSynthesis(
  transport: typeof fetch,
  input: Readonly<{
    apiKey: string;
    settings: SonioxSpeechOutputSettings;
    language: string;
    deadlineAt: number;
    listener: SynthesisListener;
  }>,
): Effect.Effect<Opening<SynthesisLink>> {
  return Effect.map(
    upgradeSocket({
      transport,
      url: sonioxSpeechOutputUrl,
      apiKey: input.apiKey,
      deadlineAt: input.deadlineAt,
      prefix: "soniox_tts",
    }),
    (opening): Opening<SynthesisLink> =>
      opening.ok
        ? {
            ok: true,
            link: synthesisOver(
              opening.link,
              sonioxSynthesisConfiguration(input.settings, input.language),
              input.listener,
            ),
          }
        : opening,
  );
}
