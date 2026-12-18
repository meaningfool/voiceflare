// Cascade's speech output, Soniox's real-time text-to-speech, on workerd against its wire: the
// upgrade with the key in its header, the configuration sent with the first text and asking for
// timestamps, the text and its end, the audio joined across a split sample, the character
// timestamps grouped into words across messages, a cancel, and Soniox's close of the stream, by
// its code alone.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { providersPlatform, type ProvidersPlatform } from "./testing/providersPlatform.ts";

let platform: ProvidersPlatform;

beforeAll(async () => {
  platform = await providersPlatform();
}, 30_000);

afterAll(async () => {
  await platform?.dispose();
});

/** The upgrade a scenario's stream opens with, its key naming the scenario. */
const upgrade = (scenario: string) => ({
  path: "/tts-websocket",
  method: "GET",
  authorization: `Bearer probe-key-${scenario}`,
  apiKey: null,
  upgrade: "websocket",
  accept: null,
  body: null,
});

const configuration = {
  stream_id: "cascade-output",
  model: "tts-rt-v2",
  language: "fr",
  voice: "Manon",
  audio_format: "pcm_s16le",
  sample_rate: 24_000,
  return_timestamps: true,
};

describe("Soniox text-to-speech on workerd", () => {
  it("speaks an output's text with its words timed, whole samples and its end", async () => {
    const report = await platform.probe({ probe: "tts", scenario: "tts" });

    expect(report).toEqual({
      // 3 bytes, then 5: the split sample is held, then joined.
      audio: [2, 6],
      words: [
        { text: "Bonjour", startMs: 0, endMs: 350 },
        { text: "le", startMs: 400, endMs: 500 },
        { text: "monde.", startMs: 550, endMs: 850 },
      ],
      lost: [],
      ended: true,
    });
    expect(await platform.received("tts")).toEqual([
      upgrade("tts"),
      { message: configuration },
      { message: { stream_id: "cascade-output", text: "Bonjour ", text_end: false } },
      { message: { stream_id: "cascade-output", text: "le monde.", text_end: false } },
      { message: { stream_id: "cascade-output", text: "", text_end: true } },
    ]);
  });

  it("reports Soniox's close by its code, never its words, even one that repeats the key", async () => {
    const report = await platform.probe({ probe: "tts", scenario: "tts-closed" });

    expect(report).toEqual({
      audio: [],
      words: [],
      lost: [{ code: "soniox_tts_closed_1011", reason: "" }],
      ended: false,
    });
  });

  it("cancels the stream at Soniox, and reports nothing after", async () => {
    const report = await platform.probe({ probe: "tts", scenario: "tts-cancel", cancel: "yes" });

    expect(report).toEqual({ audio: [], words: [], lost: [] });
    // The cancel reaches Soniox after the probe answered.
    await vi.waitFor(async () =>
      expect(await platform.received("tts-cancel")).toEqual([
        upgrade("tts-cancel"),
        { message: configuration },
        { message: { stream_id: "cascade-output", text: "Bonjour ", text_end: false } },
        { message: { stream_id: "cascade-output", cancel: true } },
      ]),
    );
  });
});
