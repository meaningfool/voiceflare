/**
 * Realtime's execution handle (R12): what a fresh Performer needs to carry out Ending after a
 * restart. The call's id, to hang up that exact call; the two facts package 7's Realtime kit
 * keeps in Runtime's storage for executions (`worker/providers/openaiRealtime/executionState.ts`):
 * whether the participant's speech was buffered and not yet committed, and whether the side
 * connection was open, so that the events it carried during the restart may be missing; and
 * the answer last committed while it still awaits its transcript, by its item, which package 7's
 * Runtime keeps with its final input (`activeInputItemId`), so that Ending knows that answer may
 * be lost and that a commit holds it. The Run stores it as opaque text, through this codec; the
 * Performer updates it as its reports change these facts.
 *
 * A handle the codec cannot read keeps nothing, as package 7 reads a record it cannot decode:
 * no call to hang up by id, no speech, no answer awaiting its transcript, no open side
 * connection.
 *
 * Piece: executions/realtime
 * Implements: R12
 * Plan: ../../../../docs/plans/runtime-target-design.md#rules
 */
import { Schema } from "effect";

export const RealtimeHandle = Schema.Struct({
  callId: Schema.String,
  inputBuffered: Schema.Boolean,
  awaitedCommit: Schema.NullOr(Schema.String),
  sideConnectionOpen: Schema.Boolean,
});

export type RealtimeHandle = typeof RealtimeHandle.Type;

const codec = Schema.fromJsonString(RealtimeHandle);
const encodeHandle = Schema.encodeSync(codec);
const decodeHandle = Schema.decodeUnknownSync(codec);

export function storedHandle(handle: RealtimeHandle): string {
  return encodeHandle(handle);
}

/** The handle as stored, or what an unreadable one keeps: nothing. */
export function readHandle(stored: string | null): RealtimeHandle | null {
  if (stored === null) return null;

  try {
    return decodeHandle(stored, { onExcessProperty: "error" });
  } catch {
    return null;
  }
}
