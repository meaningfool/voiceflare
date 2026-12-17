/**
 * Gradium's text-to-speech (`wss://api.gradium.ai/api/speech/tts`) as Cascade's speech output.
 * Each output is one stream on a connection of its own: the key in its upgrade's `x-api-key`
 * header, then its `setup`, and the stream opens once Gradium answers `ready`, by the opening's
 * deadline (`gradiumWire.ts`).
 *
 * - Gradium joins its text messages with a space, so the stream sends only whole words: the text
 *   received up to its last space, then, once the text is complete, the rest and
 *   `end_of_stream`.
 * - Audio arrives as base64 PCM at 24 kHz in `audio` messages, until Gradium's own
 *   `end_of_stream`, which completes the stream. A sample split across two messages is joined.
 * - Gradium times what it speaks: each `text` it sends is a stretch of the output's words, with
 *   when it starts and stops in the stream's audio. Each is one timed word of the output, in
 *   milliseconds, as Cascade trims a cut reply by them.
 * - Gradium has no cancel message: `cancel` closes the connection, and no later audio is
 *   delivered.
 * - An error message, a message that does not read, Gradium's end before the text's, and a close
 *   or an error before the stream completed are the stream lost, reported once; before `ready`,
 *   the opening fails with it instead. Nothing after the stream's end is read.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: Gradium's text-to-speech WebSocket.
 */
import { Effect, Redacted } from "effect";
import {
  gradiumSynthesisSetup,
  readGradiumSynthesisMessage,
  wholeWordsEnd,
  type GradiumSynthesisRequest,
} from "./gradiumWire.ts";
import type { GradiumSpeechOutputSettings } from "./settings.ts";
import {
  closeOf,
  closeSocket,
  readiness,
  sendOn,
  upgradeSocket,
  type Opening,
  type ProviderSocket,
} from "./socket.ts";
import type { SynthesisLink, SynthesisListener } from "./speech.ts";

const gradiumSpeechOutputUrl = "https://api.gradium.ai/api/speech/tts";

/**
 * Wraps an accepted socket, its `setup` sent, as a synthesis stream reporting to `listener` once
 * it is ready; until then, what it would report settles `ready` instead.
 */
function synthesisOver(socket: ProviderSocket, listener: SynthesisListener) {
  const ready = readiness();
  /** Text received and not sent yet: what follows the last space sent. */
  let unsent = "";
  let given = false;
  let textEnded = false;
  let endSent = false;
  /** The stream completed, was lost, or was cancelled: nothing more is reported. */
  let settled = false;
  // PCM samples are two bytes; a message's audio can split one.
  let carry: Uint8Array | null = null;

  const lose = (code: string, reason: string) => {
    if (settled) return;
    settled = true;
    closeSocket(socket, "synthesis_lost");

    // Before `ready`, the opening fails with it; the owner never had the stream.
    if (!ready.settled()) return ready.settle(code);
    listener.lost(code, reason);
  };

  const send = (message: GradiumSynthesisRequest) => {
    if (settled) return false;

    if (sendOn(socket, JSON.stringify(message))) return true;
    lose("gradium_tts_send_failed", "");

    return false;
  };

  /** Sends the whole words received so far, and the rest with the stream's end once complete. */
  const sendText = () => {
    if (settled || endSent) return !settled;
    const end = textEnded ? unsent.length : wholeWordsEnd(unsent);
    const words = unsent.slice(0, end).trim();
    unsent = unsent.slice(end);

    if (words !== "" && !send({ type: "text", text: words })) return false;

    if (!textEnded) return true;
    endSent = true;

    return send({ type: "end_of_stream" });
  };

  socket.addEventListener("message", (event) => {
    if (settled) return;
    const read = readGradiumSynthesisMessage(event.data);

    switch (read.kind) {
      case "error":
        return lose(read.code, "");
      case "ignored":
        return;
      case "ready":
        return ready.settle(null);
      case "finished":
        if (!endSent) return lose("gradium_tts_stream_ended", "");
        settled = true;
        listener.ended();
        closeSocket(socket, "synthesis_complete");

        return;
      case "spoken":
        if (read.word !== null) listener.words([read.word]);

        return;
      case "audio": {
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

        return;
      }
    }
  });
  socket.addEventListener("close", (event) => {
    const { code, reason } = closeOf(event);
    lose(`gradium_tts_closed_${String(code)}`, reason);
  });
  socket.addEventListener("error", () => lose("gradium_tts_socket_error", ""));

  const link: SynthesisLink = {
    text: (piece) => {
      if (textEnded || piece === "") return !settled;
      unsent += piece;
      given ||= unsent.trim() !== "";

      return sendText();
    },
    end: () => {
      if (textEnded) return !settled;
      textEnded = true;

      // A stream given no text synthesizes nothing: it completes at once.
      if (!given) {
        if (settled) return false;
        settled = true;
        listener.ended();
        closeSocket(socket, "synthesis_empty");

        return true;
      }

      return sendText();
    },
    cancel: () => {
      if (settled) return;
      settled = true;
      closeSocket(socket, "synthesis_cancelled");
    },
  };

  return { link, ready };
}

/**
 * Opens a synthesis stream's connection on Gradium with the session's settings, ready by
 * `deadlineAt`, through `transport`. Gradium is sent only the voice, which speaks the Run's
 * language: Cascade refused any other at Start.
 */
export function openGradiumSynthesis(
  transport: typeof fetch,
  input: Readonly<{
    apiKey: Redacted.Redacted<string>;
    settings: GradiumSpeechOutputSettings;
    deadlineAt: number;
    listener: SynthesisListener;
  }>,
): Effect.Effect<Opening<SynthesisLink>> {
  return Effect.flatMap(
    upgradeSocket({
      transport,
      url: gradiumSpeechOutputUrl,
      apiKey: input.apiKey,
      keyHeader: "x-api-key",
      deadlineAt: input.deadlineAt,
      prefix: "gradium_tts",
    }),
    (opening): Effect.Effect<Opening<SynthesisLink>> => {
      if (!opening.ok) return Effect.succeed(opening);
      const socket = opening.link;
      const stream = synthesisOver(socket, input.listener);

      if (!sendOn(socket, JSON.stringify(gradiumSynthesisSetup(input.settings)))) {
        stream.link.cancel();

        return Effect.succeed({ ok: false, code: "gradium_tts_setup_failed", status: null });
      }

      return Effect.map(
        stream.ready.wait(input.deadlineAt, "gradium_tts_ready_timed_out"),
        (failed): Opening<SynthesisLink> => {
          if (failed === null) return { ok: true, link: stream.link };
          stream.link.cancel();

          return { ok: false, code: failed, status: null };
        },
      );
    },
  );
}
