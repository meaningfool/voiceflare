// Cascade's speech input, Soniox's real-time speech-to-text, on workerd against its wire: the
// upgrade with the key in its header, the configuration as the first message, the audio as binary
// frames, what Soniox hears read in order, `finalize` answered by `<fin>`, and the empty frame
// that ends the stream.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { providersPlatform, type ProvidersPlatform } from "./testing/providersPlatform.ts";

let platform: ProvidersPlatform;

beforeAll(async () => {
  platform = await providersPlatform();
}, 30_000);

afterAll(async () => {
  await platform?.dispose();
});

describe("Soniox speech-to-text on workerd", () => {
  it("configures the stream, reads the turn and its end, and settles a finalize", async () => {
    const report = await platform.probe({ probe: "stt", scenario: "stt" });

    expect(report).toEqual({
      sent: [true, true],
      finalizing: true,
      heard: [
        { kind: "provisional", text: "Bon" },
        { kind: "final", text: "Bonjour." },
        { kind: "endpoint" },
        { kind: "final", text: " Oui" },
        { kind: "finalized" },
      ],
      lost: [],
    });

    // The stream's end reaches Soniox after the probe answered.
    await vi.waitFor(async () =>
      expect(await platform.received("stt")).toEqual([
        {
          path: "/transcribe-websocket",
          method: "GET",
          authorization: "Bearer probe-key-stt",
          apiKey: null,
          upgrade: "websocket",
          accept: null,
          body: null,
        },
        {
          message: {
            model: "stt-rt-v6",
            audio_format: "pcm_s16le",
            sample_rate: 16_000,
            num_channels: 1,
            language_hints: ["fr"],
            enable_endpoint_detection: true,
            endpoint_sensitivity: -0.3,
            max_endpoint_delay_ms: 3000,
            endpoint_latency_adjustment_level: 0,
          },
        },
        { audioBytes: 640 },
        { audioBytes: 640 },
        { message: { type: "finalize" } },
        { ended: true },
      ]),
    );
  });
});
