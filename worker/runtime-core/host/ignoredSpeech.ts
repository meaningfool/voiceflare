/**
 * The participant's speech a Run ignored (Invariant 8, D9), as the host records it in its
 * diagnostics (`run.participant_speech_ignored`): each commit the Record holds as ignored is
 * recorded once, from the pass that filed it ignored, with the step it was filed under then. Which
 * event that pass handled does not matter, since each execution files an ignored commit at its own
 * time: Realtime when the participant's turn ends, Gemini Live and Cascade when they first hear the
 * participant's speech. A later pass that files more of the same commit, its words or the step of
 * its turn's end, records nothing more. The Record never clears a commit's `ignored` mark, and a
 * restart resumes from the Record as stored, so no commit is recorded twice.
 *
 * Piece: host
 * Implements: D9
 */
import type { RecordState } from "../record/record.ts";

/** One commit a pass filed ignored, as `run.participant_speech_ignored` names it. */
type IgnoredSpeech = Readonly<{ commitId: string; step: string }>;

/**
 * The commits a pass filed ignored, in transcript order: those the Record after the pass holds as
 * ignored and the Record before it did not.
 */
export function speechIgnoredBy(before: RecordState, after: RecordState): readonly IgnoredSpeech[] {
  if (after.transcript === before.transcript) return [];

  const known = new Set(
    before.transcript.flatMap((entry) =>
      entry.role === "participant" && entry.ignored ? [entry.commitId] : [],
    ),
  );

  return after.transcript.flatMap((entry) =>
    entry.role === "participant" && entry.ignored && !known.has(entry.commitId)
      ? [{ commitId: entry.commitId, step: entry.step }]
      : [],
  );
}
