// Lab's transcript digests: a transcript's SHA-256, over its canonical JSON, as Runtime computes it
// (worker/shared/runtimeTranscriptSnapshot.ts). The platform's WebCrypto digest is a promise, which
// Lab's Effect code reads here alone.
import * as Effect from "effect/Effect";
import {
  computeRuntimeTranscriptDigest,
  createRuntimeTranscriptSnapshot,
  type RuntimeTranscript,
} from "../../shared/runtimeTranscriptSnapshot.ts";

/** The transcript's digest, as Runtime's snapshots name it. */
export const labTranscriptDigest = (transcript: RuntimeTranscript) =>
  Effect.promise(() => computeRuntimeTranscriptDigest(transcript));

/** The snapshot of the transcript at `revision`, with its digest and turn count. */
export const labTranscriptSnapshot = (revision: number, transcript: RuntimeTranscript) =>
  Effect.promise(() => createRuntimeTranscriptSnapshot(revision, transcript));
