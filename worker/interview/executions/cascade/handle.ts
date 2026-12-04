/**
 * Cascade's execution handle (R12): what a fresh Performer needs to carry out Ending after a
 * restart. The session's id, to release that session; and the commit that the participant's
 * words heard and not yet settled took, while there are any, which package 7's Runtime keeps
 * with its final input (`activeInputItemId`), so that the session released after the restart
 * closes with that input pending (`session_closed_with_pending_input`, D22) and Ending's
 * settlement names that commit, as Realtime's handle keeps the answer that awaits its
 * transcript. The Run stores it as opaque text, through this codec; the Performer updates it as
 * its reports change these facts.
 *
 * A handle the codec cannot read keeps nothing, as Realtime's: no session to name, no words
 * heard.
 *
 * Piece: executions/cascade
 * Implements: R12
 * Plan: ../../../../docs/plans/runtime-target-design.md#rules
 */
import { Schema } from "effect";

export const CascadeHandle = Schema.Struct({
  sessionId: Schema.String,
  heardCommit: Schema.NullOr(Schema.String),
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
