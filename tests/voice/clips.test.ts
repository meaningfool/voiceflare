import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadClip } from "./lab.ts";

/**
 * A WAV file as its RIFF chunks declare it: its format, its channels, its rate, its sample size,
 * and its samples, read from its data chunk. A file that is not RIFF WAVE reads as none.
 */
function readWav(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));

  if (bytes.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let format: Readonly<{ code: number; channels: number; rateHz: number; bits: number }> | null =
    null;
  let samples: Int16Array | null = null;

  for (let at = 12; at + 8 <= bytes.byteLength;) {
    const size = view.getUint32(at + 4, true);
    const body = at + 8;

    if (tag(at) === "fmt ")
      format = {
        code: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        rateHz: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };

    if (tag(at) === "data")
      samples = Int16Array.from({ length: Math.floor(size / 2) }, (_, index) =>
        view.getInt16(body + index * 2, true),
      );
    at = body + size + (size % 2);
  }

  return { format, samples };
}

/** The level of a stretch of samples: their root mean square. */
function level(samples: Int16Array): number {
  let sum = 0;

  for (const sample of samples) sum += sample * sample;

  return samples.length === 0 ? 0 : Math.sqrt(sum / samples.length);
}

const clipIds = ["normal-answer", "long-answer", "early-stop"] as const;

describe("the voice suite's recorded answers", () => {
  it.each(clipIds)(
    "%s is a readable WAV in the suite's format, as long as the manifest says, with its speech in its segments",
    async (id) => {
      const clip = await loadClip(id);
      const wav = readWav(await readFile(clip.path));
      const rateHz = wav?.format?.rateHz ?? 0;
      const samples = wav?.samples ?? new Int16Array();

      // PCM, mono, 24 kHz, 16-bit: the format the testkit's microphone plays.
      expect(wav?.format).toEqual({ code: 1, channels: 1, rateHz: 24_000, bits: 16 });
      expect(samples.length / rateHz).toBeCloseTo(clip.durationSeconds, 6);

      // The segments cover the clip in order, without overlapping, and say its text.
      expect(clip.segments.at(0)?.startSeconds).toBe(0);
      expect(clip.segments.at(-1)?.endSeconds).toBe(clip.durationSeconds);
      expect(clip.segments.map(({ text }) => text).join(" ")).toBe(clip.text);

      const bounds = clip.segments.map(({ startSeconds, endSeconds }, index) => ({
        ordered: startSeconds < endSeconds,
        afterPrevious: startSeconds >= (clip.segments[index - 1]?.endSeconds ?? 0),
        // Speech, not silence, in each segment.
        level: level(
          samples.subarray(Math.round(startSeconds * rateHz), Math.round(endSeconds * rateHz)),
        ),
      }));
      expect(bounds.every(({ ordered, afterPrevious }) => ordered && afterPrevious)).toBe(true);
      expect(Math.min(...bounds.map((bound) => bound.level))).toBeGreaterThan(500);
    },
  );

  it("names the early-stop clip's own making: one segment, spoken by Soniox's tts-rt-v2 as Grace, not by macOS say", async () => {
    const clip = await loadClip("early-stop");

    expect(clip).toMatchObject({
      text: "Actually, I need to stop the interview now. Please wrap up.",
      model: "tts-rt-v2",
      voice: "Grace",
    });
    expect(clip.provenance).toContain("Soniox real-time text-to-speech");
    expect(clip.provenance).not.toContain("Samantha");
    expect(clip.segments).toEqual([
      { text: clip.text, startSeconds: 0, endSeconds: clip.durationSeconds },
    ]);
  });
});
