/**
 * Where a Realtime reply's audio begins, for the Run's turn timing (`turnTiming.ts`): OpenAI's
 * `output_audio_buffer.started`, which names the reply whose audio began to play on the call. Not
 * `response.created`, which OpenAI sends before the reply has any audio.
 *
 * Piece: host
 * Implements: none
 * I/O: none; Realtime's part answers with it (`realtime.ts`).
 */
import type { RealtimeRaw } from "../../executions/realtime/messages.ts";

/** The reply whose first audio the message marks, by OpenAI's response id; null for any other. */
export function realtimeFirstAudio(raw: RealtimeRaw): string | null {
  return raw.type === "output_audio_buffer.started" ? raw.response_id : null;
}
