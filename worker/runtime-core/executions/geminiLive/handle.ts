/**
 * Gemini Live's execution handle (R12): what a fresh Performer needs to carry out Ending after a
 * restart. Gemini's session ends when its socket closes, and the socket dies with the object, so
 * the handle holds no call to hang up and no resumption handle: only the session's diagnostic id,
 * whether the participant's speech was heard and not yet committed, and the commit whose words
 * the last answer still awaits, so that Ending reports the participant's last answer truthfully.
 * The Run stores it as opaque text, through this codec. A handle the codec cannot read keeps
 * nothing.
 *
 * Piece: executions/geminiLive
 * Implements: R12
 */
import { Schema } from "effect";

const GeminiLiveHandle = Schema.Struct({
  sessionId: Schema.String,
  inputBuffered: Schema.Boolean,
  awaitedCommit: Schema.NullOr(Schema.String),
});

export type GeminiLiveHandle = typeof GeminiLiveHandle.Type;

const codec = Schema.fromJsonString(GeminiLiveHandle);
const encodeHandle = Schema.encodeSync(codec);
const decodeHandle = Schema.decodeUnknownSync(codec);

export function storedHandle(handle: GeminiLiveHandle): string {
  return encodeHandle(handle);
}

/** The handle as stored, or what an unreadable one keeps: nothing. */
export function readHandle(stored: string | null): GeminiLiveHandle | null {
  if (stored === null) return null;

  try {
    return decodeHandle(stored, { onExcessProperty: "error" });
  } catch {
    return null;
  }
}
