/**
 * Gradium's speech-to-text (`wss://api.gradium.ai/api/speech/asr`) as Cascade's speech input. Each
 * recognition stream is one connection: the key in its upgrade's `x-api-key` header, then its
 * `setup`, and the stream opens once Gradium answers `ready`, by the opening's deadline. The
 * participant's 16 kHz PCM then goes as it comes, each 20 ms frame of the page's in an `audio`
 * message of its own (`gradiumWire.ts`).
 *
 * - Each `text` is final words: Gradium commits them a delay after their speech
 *   (`delayInFrames`) and never revises them. Each after the stream's first is joined to the
 *   turn's words with one space.
 * - Gradium sends no end of turn: every 80 ms a `step` says how likely it is that the participant
 *   stopped, and Cascade's turn rule (`gradiumTurnRule`) decides from it. Once it holds while words
 *   are pending, the stream sends a `flush`; Gradium sends the text it settled, then `flushed`,
 *   which ends the turn. A rule that already held when the turn's last words arrive, a delay after
 *   their speech, ends the turn at once.
 * - `finalize` sends a `flush` of its own: its `flushed` answers it, after the text it settled,
 *   and the turn rule sends no flush once it was asked.
 * - `close` ends the stream with `end_of_stream` and closes the connection.
 * - An error message, a message that does not read, Gradium's end of the stream, a close or an
 *   error the owner did not ask for is the stream lost, reported once; before `ready`, the
 *   opening fails with it instead.
 *
 * A Gradium session lasts at most 300 seconds, its WebSocket reference says: Cascade opens a fresh
 * stream for each of the participant's turns, so a normal conversation stays well under it, and a
 * single turn longer than that is lost at Gradium's limit.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: Gradium's speech-to-text WebSocket.
 */
import { Effect, Redacted } from "effect";
import {
  gradiumAudio,
  gradiumRecognitionSetup,
  gradiumTurnRule,
  readGradiumRecognitionMessage,
  type GradiumRecognitionRequest,
} from "./gradiumWire.ts";
import type { GradiumSpeechInputSettings } from "./settings.ts";
import {
  closeOf,
  closeSocket,
  readiness,
  sendOn,
  upgradeSocket,
  type Opening,
  type ProviderSocket,
} from "./socket.ts";
import type { RecognitionLink, RecognitionListener } from "./speech.ts";

const gradiumSpeechInputUrl = "https://api.gradium.ai/api/speech/asr";

/**
 * Wraps an accepted socket, its `setup` sent, as a recognition stream reporting to `listener` once
 * it is ready; until then, what it would report settles `ready` instead.
 */
function recognitionOver(
  socket: ProviderSocket,
  settings: GradiumSpeechInputSettings,
  listener: RecognitionListener,
) {
  const ready = readiness();
  const rule = gradiumTurnRule(settings);
  let released = false;
  let lost = false;
  /** Whether the stream delivered words, which the next follow with a space. */
  let spoken = false;
  /** Words heard that no turn's end has closed yet. */
  let pending = false;
  /** Whether the turn rule holds now. */
  let stopped = false;
  let nextFlushId = 1;
  /** The flush the turn rule sent, until its `flushed`. */
  let turnFlush: number | null = null;
  /** The flush a finalization sent, until its `flushed`. */
  let finalizeFlush: number | null = null;

  const lose = (code: string, reason: string) => {
    if (released || lost) return;
    lost = true;
    closeSocket(socket, "recognition_lost");

    // Before `ready`, the opening fails with it; the owner never had the stream.
    if (!ready.settled()) return ready.settle(code);
    listener.lost(code, reason);
  };

  const sendJson = (message: GradiumRecognitionRequest) => sendOn(socket, JSON.stringify(message));

  /** The turn ends at a flush of its own, once the rule holds while words are pending. */
  const endTurnWhenStopped = () => {
    if (!stopped || !pending || turnFlush !== null || finalizeFlush !== null) return;
    turnFlush = nextFlushId++;

    if (!sendJson({ type: "flush", flush_id: turnFlush })) lose("gradium_stt_send_failed", "");
  };

  socket.addEventListener("message", (event) => {
    if (released || lost) return;
    const read = readGradiumRecognitionMessage(event.data);

    switch (read.kind) {
      case "error":
        return lose(read.code, "");
      case "finished":
        return lose("gradium_stt_finished", "");
      case "ignored":
        return;
      case "ready":
        return ready.settle(null);
      case "text": {
        const words = read.text.trim();

        if (words === "") return;
        const text = spoken ? ` ${words}` : words;
        spoken = true;
        pending = true;
        listener.heard([{ kind: "final", text }]);

        return endTurnWhenStopped();
      }

      case "step":
        stopped = rule.step(read.inactivity);

        return endTurnWhenStopped();
      case "flushed":
        // Gradium sends the text a flush settled before its `flushed`.
        if (read.flushId === turnFlush) {
          turnFlush = null;
          pending = false;
          listener.heard([{ kind: "endpoint" }]);
        } else if (read.flushId === finalizeFlush) {
          finalizeFlush = null;
          pending = false;
          listener.heard([{ kind: "finalized" }]);
        }

        return;
    }
  });
  socket.addEventListener("close", (event) => {
    const { code, reason } = closeOf(event);
    lose(`gradium_stt_closed_${String(code)}`, reason);
  });
  socket.addEventListener("error", () => lose("gradium_stt_socket_error", ""));

  const link: RecognitionLink = {
    send: (pcm) => !released && !lost && sendJson(gradiumAudio(pcm)),
    finalize: () => {
      if (released || lost) return false;
      finalizeFlush = nextFlushId++;

      return sendJson({ type: "flush", flush_id: finalizeFlush });
    },
    close: () => {
      if (released) return;
      released = true;
      // Ends the stream; nothing after it is read.
      sendJson({ type: "end_of_stream" });
      closeSocket(socket, "recognition_released");
    },
  };

  return { link, ready };
}

/**
 * Opens a recognition stream on Gradium with the session's settings in the Run's language, ready
 * by `deadlineAt`, through `transport`.
 */
export function openGradiumRecognition(
  transport: typeof fetch,
  input: Readonly<{
    apiKey: Redacted.Redacted<string>;
    settings: GradiumSpeechInputSettings;
    language: string;
    deadlineAt: number;
    listener: RecognitionListener;
  }>,
): Effect.Effect<Opening<RecognitionLink>> {
  return Effect.flatMap(
    upgradeSocket({
      transport,
      url: gradiumSpeechInputUrl,
      apiKey: input.apiKey,
      keyHeader: "x-api-key",
      deadlineAt: input.deadlineAt,
      prefix: "gradium_stt",
    }),
    (opening): Effect.Effect<Opening<RecognitionLink>> => {
      if (!opening.ok) return Effect.succeed(opening);
      const socket = opening.link;
      const stream = recognitionOver(socket, input.settings, input.listener);

      if (
        !sendOn(socket, JSON.stringify(gradiumRecognitionSetup(input.settings, input.language)))
      ) {
        stream.link.close();

        return Effect.succeed({ ok: false, code: "gradium_stt_setup_failed", status: null });
      }

      return Effect.map(
        stream.ready.wait(input.deadlineAt, "gradium_stt_ready_timed_out"),
        (failed): Opening<RecognitionLink> => {
          if (failed === null) return { ok: true, link: stream.link };
          stream.link.close();

          return { ok: false, code: failed, status: null };
        },
      );
    },
  );
}
