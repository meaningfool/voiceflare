// Cascade's speech output on Gradium's text-to-speech, on workerd against its wire: the upgrade
// with the key in its `x-api-key` header, the setup with the voice's id and 24 kHz PCM, the stream
// opened at Gradium's `ready`, the text sent in whole words, then its end, the audio joined across
// a split sample, each `text` Gradium times (`start_s`, `stop_s`) read as a timed word, a cancel,
// which closes the connection, and Gradium's error.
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
  path: "/api/speech/tts",
  method: "GET",
  authorization: null,
  apiKey: `probe-key-${scenario}`,
  upgrade: "websocket",
  accept: null,
  body: null,
});

/** Manon, Gradium's French voice, by its id in Gradium's catalog. */
const setup = {
  message: {
    type: "setup",
    model_name: "default",
    voice_id: "p1fSBpcmVWngBqVd",
    output_format: "pcm_24000",
  },
};

describe("Gradium text-to-speech on workerd", () => {
  it("speaks an output's text sent in whole words, with each word Gradium timed, whole samples and its end", async () => {
    const report = await platform.probe({ probe: "tts", provider: "gradium", scenario: "g-tts" });

    expect(report).toEqual({
      // 3 bytes, then 5: the split sample is held, then joined.
      audio: [2, 6],
      // Gradium's `start_s` and `stop_s`, in milliseconds from the stream's start.
      words: [
        { text: "Bonjour", startMs: 0, endMs: 300 },
        { text: "le", startMs: 400, endMs: 700 },
        { text: "monde.", startMs: 800, endMs: 1100 },
      ],
      lost: [],
      ended: true,
    });
    // "Bonjour " then "le monde.": Gradium joins its text messages with a space, so each message
    // holds whole words, and the last one goes with the text's end. The stream closes once
    // complete, after the probe answered.
    await vi.waitFor(async () =>
      expect(await platform.received("g-tts")).toEqual([
        upgrade("g-tts"),
        setup,
        { message: { type: "text", text: "Bonjour" } },
        { message: { type: "text", text: "le" } },
        { message: { type: "text", text: "monde." } },
        { message: { type: "end_of_stream" } },
        { closed: true },
      ]),
    );
  });

  it("closes the connection on cancel, Gradium having no cancel message, and reports nothing after", async () => {
    const report = await platform.probe({
      probe: "tts",
      provider: "gradium",
      scenario: "g-tts-cancel",
      cancel: "yes",
    });

    expect(report).toEqual({ audio: [], words: [], lost: [] });
    await vi.waitFor(async () =>
      expect(await platform.received("g-tts-cancel")).toEqual([
        upgrade("g-tts-cancel"),
        setup,
        { message: { type: "text", text: "Bonjour" } },
        { closed: true },
      ]),
    );
  });

  it("loses the stream with Gradium's error code", async () => {
    const report = await platform.probe({
      probe: "tts",
      provider: "gradium",
      scenario: "gradium-tts-error",
    });

    expect(report).toEqual({
      audio: [],
      words: [],
      lost: [{ code: "gradium_tts_error_1011", reason: "" }],
      ended: false,
    });
  });
});
