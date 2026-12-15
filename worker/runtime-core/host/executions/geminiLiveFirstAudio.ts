/**
 * Where a Gemini Live reply's audio begins, for the Run's turn timing (`turnTiming.ts`): the
 * driver's `model.audio`, which it delivers once per model turn, when the turn's first audio frame
 * goes to the page. Gemini numbers no turn: the driver does, and the turn names the reply.
 *
 * Piece: host
 * Implements: none
 * I/O: none; Gemini Live's part answers with it (`geminiLive.ts`).
 */
import type { GeminiLiveRaw } from "../../executions/geminiLive/messages.ts";

/** The model turn whose first audio the message marks, as `turn:<n>`; null for any other. */
export function geminiLiveFirstAudio(raw: GeminiLiveRaw): string | null {
  return raw.type === "model.audio" ? `turn:${String(raw.turn)}` : null;
}
