/**
 * Cascade's execution handle (R12): what a fresh Performer needs to carry out Ending after a
 * restart. Cascade's provider streams end when their sockets close, and the sockets die with the
 * object, so the handle holds no call to hang up: only the session's diagnostic id, whether the
 * participant's speech was heard and not yet committed, and the commit whose words the last
 * answer still awaits, so that Ending reports the participant's last answer truthfully. The Run
 * stores it as opaque text, through this codec. A handle the codec cannot read keeps nothing.
 *
 * Piece: executions/cascade
 * Implements: R12
 */
import { Schema } from "effect";

const CascadeHandle = Schema.Struct({
  sessionId: Schema.String,
  inputBuffered: Schema.Boolean,
  awaitedCommit: Schema.NullOr(Schema.String),
});

export type CascadeHandle = typeof CascadeHandle.Type;

const codec = Schema.fromJsonString(CascadeHandle);
const encodeHandle = Schema.encodeSync(codec);
const decodeHandle = Schema.decodeUnknownSync(codec);

export function storedHandle(handle: CascadeHandle): string {
  return encodeHandle(handle);
}

/** The handle as stored, or what an unreadable one keeps: nothing. */
export function readHandle(stored: string | null): CascadeHandle | null {
  if (stored === null) return null;

  try {
    return decodeHandle(stored, { onExcessProperty: "error" });
  } catch {
    return null;
  }
}
