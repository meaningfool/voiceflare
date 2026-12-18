import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { runSafetyIdentifier } from "./safetyIdentifier.ts";

/** The identifier as the platform's own SHA-256 computes it. */
function platformDigest(runId: string): string {
  return createHash("sha256").update(`voiceflare-run:${runId}`).digest("hex");
}

describe("a Run's safety identifier", () => {
  it("is the SHA-256 of the Run's id, whatever its length or characters", () => {
    // Ids that end each side of a 64-byte block's boundary, and ids beyond one block.
    const lengths = [0, 1, 40, 41, 47, 48, 49, 55, 56, 64, 111, 112, 113, 200, 1_000];
    const runIds = [
      ...lengths.map((length) => "r".repeat(length)),
      "run_123",
      "01J9Z3K4X6Y8Q2W5E7R9T1U3I5",
      "participant@example.com",
      "Zoë · 参加者 · 🎙️",
    ];

    expect(runIds.map(runSafetyIdentifier)).toEqual(runIds.map(platformDigest));
  });
});
