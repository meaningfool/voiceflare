// Cascade's speech input on Gradium's speech-to-text, on workerd against its wire: the upgrade with
// the key in its `x-api-key` header, the setup as the first message and the stream opened at
// Gradium's `ready`, each 20 ms frame of audio in a message of its own, the words read in order,
// the turn ended at the flush Cascade's turn rule sent, a finalization's flush settling the words
// after it, and the stream's end; and an opening that Gradium refuses, or never readies.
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
  path: "/api/speech/asr",
  method: "GET",
  authorization: null,
  apiKey: `probe-key-${scenario}`,
  upgrade: "websocket",
  accept: null,
  body: null,
});

/** The setup at Gradium's recommended settings, in French. */
const setup = {
  message: {
    type: "setup",
    model_name: "default",
    input_format: "pcm_16000",
    json_config: { language: "fr", delay_in_frames: 10 },
  },
};

describe("Gradium speech-to-text on workerd", () => {
  it("opens at ready, sends 20 ms frames, ends the turn at its rule's flush, and settles a finalize", async () => {
    const report = await platform.probe({ probe: "stt", provider: "gradium", scenario: "g-stt" });

    expect(report).toEqual({
      sent: [true, true],
      finalizing: true,
      heard: [
        { kind: "final", text: "Bonjour." },
        { kind: "endpoint" },
        // Gradium's words carry no leading space: the stream joins them to what it heard.
        { kind: "final", text: " Oui" },
        { kind: "finalized" },
      ],
      lost: [],
    });

    // The stream's end reaches Gradium after the probe answered.
    await vi.waitFor(async () =>
      expect(await platform.received("g-stt")).toEqual([
        upgrade("g-stt"),
        setup,
        // Each of the page's 20 ms frames at 16 kHz, 640 bytes, in a message of its own.
        { audioBytes: 640 },
        { audioBytes: 640 },
        // The turn rule held on the third step over 0.5 at the 2 s horizon, with words pending.
        { message: { type: "flush", flush_id: 1 } },
        { message: { type: "flush", flush_id: 2 } },
        { message: { type: "end_of_stream" } },
      ]),
    );
  });

  it("fails the opening with Gradium's error code when it refuses the setup", async () => {
    expect(
      await platform.probe({ probe: "stt", provider: "gradium", scenario: "gradium-stt-refused" }),
    ).toEqual({
      opening: { ok: false, code: "gradium_stt_error_1008", status: null },
    });
    expect(await platform.received("gradium-stt-refused")).toEqual([
      upgrade("gradium-stt-refused"),
      setup,
    ]);
  });

  it("fails the opening at its deadline when Gradium never answers ready", async () => {
    expect(
      await platform.probe({
        probe: "stt",
        provider: "gradium",
        scenario: "gradium-stt-silent",
        deadlineMs: "300",
      }),
    ).toEqual({
      opening: { ok: false, code: "gradium_stt_ready_timed_out", status: null },
    });

    // The abandoned stream is ended at Gradium.
    await vi.waitFor(async () =>
      expect(await platform.received("gradium-stt-silent")).toEqual([
        upgrade("gradium-stt-silent"),
        setup,
        { message: { type: "end_of_stream" } },
      ]),
    );
  });
});
