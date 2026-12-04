import { describe, expect, it } from "vitest";
import {
  canonicalizeRuntimeTranscript,
  computeRuntimeTranscriptDigest,
  createRuntimeTranscriptSnapshot,
  matchesTranscriptSnapshotRef,
  toTranscriptSnapshotRef,
} from "./runtimeTranscriptSnapshot.ts";

describe("Runtime Transcript snapshots", () => {
  // Literal UTF-8 canonical bytes and SHA-256 computed independently with Python hashlib.
  it("matches the fixed ordered transcript vector and exact identity axes", async () => {
    const transcript = {
      turns: [
        { role: "conversationAgent" as const, text: "A closing question." },
        { role: "participant" as const, text: "  Keep the spaces.  " },
      ],
    };

    const reference = {
      revision: 7,
      digest: "sha256:0a11a5190b328ee62b08747a9a0d7f8f74109ebdbc1dcb2e6b43dd02a69b1104",
      turnCount: 2,
    };

    expect(canonicalizeRuntimeTranscript(transcript)).toBe(
      '{"turns":[{"role":"conversationAgent","text":"A closing question."},{"role":"participant","text":"  Keep the spaces.  "}]}',
    );
    await expect(computeRuntimeTranscriptDigest(transcript)).resolves.toBe(reference.digest);
    const snapshot = await createRuntimeTranscriptSnapshot(7, transcript);
    expect(snapshot).toEqual({ ...reference, transcript });
    expect(toTranscriptSnapshotRef(snapshot)).toEqual(reference);
    expect(matchesTranscriptSnapshotRef(snapshot, reference)).toBe(true);

    for (const mismatched of [
      { ...reference, revision: 8 },
      { ...reference, digest: "sha256:wrong" },
      { ...reference, turnCount: 1 },
    ])
      expect(matchesTranscriptSnapshotRef(snapshot, mismatched)).toBe(false);
  });
  // Lab and Product compute the digest of what a Runtime sends, so every version writes each
  // turn's fields in its role's order, whatever order they arrive in (#1273).
  it("matches the fixed vector of turns with their step, ids and flags, in each role's field order", async () => {
    const transcript = {
      turns: [
        {
          outputTokens: 12,
          cut: false,
          replyId: null,
          outputId: "reply-1",
          step: "closing",
          text: "A closing question.",
          role: "conversationAgent" as const,
        },
        {
          ignored: true,
          commitId: "item-1",
          step: "question-1",
          text: "  Keep the spaces.  ",
          role: "participant" as const,
        },
      ],
    };

    expect(canonicalizeRuntimeTranscript(transcript)).toBe(
      '{"turns":[{"role":"conversationAgent","text":"A closing question.","step":"closing","outputId":"reply-1","replyId":null,"cut":false,"outputTokens":12},{"role":"participant","text":"  Keep the spaces.  ","step":"question-1","commitId":"item-1","ignored":true}]}',
    );
    await expect(computeRuntimeTranscriptDigest(transcript)).resolves.toBe(
      "sha256:1ea9b694e106eede9bdaa34e0492d099008698b1df92f5739775c122d99035f1",
    );
  });
  it("matches the independent empty revision-zero vector", async () => {
    await expect(createRuntimeTranscriptSnapshot(0, { turns: [] })).resolves.toEqual({
      revision: 0,
      digest: "sha256:d5fb095584e9f878eda4919412601f834c18fc24b3310d16ce21830a025a95f8",
      turnCount: 0,
      transcript: { turns: [] },
    });
  });
});
