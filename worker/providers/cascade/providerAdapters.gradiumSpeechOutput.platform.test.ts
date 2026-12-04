import { Schema } from "effect";
import { read, loose } from "../../shared/testing/schemaReads.ts";
import { describe, expect, it } from "vitest";
import { kinds, providerAdaptersPlatform, settle } from "./testing/providerAdaptersPlatform.ts";

/**
 * The Gradium TTS adapter's protocol, on the real adapter, through the Runtime's interview host
 * on workerd, with the network controlled (`testing/providerAdaptersPlatform.ts`).
 */
const { platform, client, readState, attachLive, records, readResult, stop, waitPresent } =
  providerAdaptersPlatform();

describe("Cascade speech output on Gradium TTS", () => {
  const gradiumSpeechOutput = { speechOutput: { provider: "gradium" } } as const;
  const spoken = (scenario: string) => `Welcome. [${scenario}] What worked well at the event?`;

  const gradiumSchema = Schema.Array(
    Schema.Struct({
      scenario: Schema.String.pipe(Schema.NullOr),
      apiKey: Schema.String.pipe(Schema.NullOr),
      received: Schema.Array(
        loose({ type: Schema.String, text: Schema.String.pipe(Schema.optional) }),
      ),
      audio: Schema.Array(Schema.String),
      endSentAt: Schema.Number.pipe(Schema.NullOr),
      closedAt: Schema.Number.pipe(Schema.NullOr),
    }),
  );

  /** The scenario's one Gradium connection, as the fake endpoint recorded it. */
  async function gradiumConnection(scenario: string) {
    const response = await platform.dispatchFetch("https://probe.test/gradium");

    const connections = gradiumSchema
      .pipe(read)(await response.json())
      .filter((connection) => connection.scenario === scenario);

    expect(connections).toHaveLength(1);
    const [connection] = connections;

    if (connection === undefined) throw new Error(`No Gradium connection for ${scenario}`);

    return connection;
  }

  const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

  const joined = (chunks: readonly Uint8Array[]) => {
    const all = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;

    for (const chunk of chunks) {
      all.set(chunk, offset);
      offset += chunk.length;
    }

    return all;
  };

  /** Runs the scenario on Gradium until the Run ends, reporting the page's presence. */
  async function failedRun(scenario: string, prepare: string | undefined) {
    if (prepare !== undefined)
      expect((await platform.dispatchFetch(`https://probe.test/fakes/${prepare}`)).status).toBe(
        204,
      );
    const { received } = await attachLive(scenario, { executionSettings: gradiumSpeechOutput });
    const startedAt = Date.now();
    const until = Date.now() + 30_000;

    while ((await readState(scenario)).phase !== "ended" && Date.now() < until)
      await waitPresent(scenario, 1_000);
    expect(await readState(scenario)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    const failed = received.find(({ message }) => message.type === "output.failed");

    return { startedAt, failed };
  }

  it("sets up Cascade's format and voice, sends whole words, then streams audio in whole samples until Gradium's end", async () => {
    const scenario = "gradium-speaks";
    const { received } = await attachLive(scenario, { executionSettings: gradiumSpeechOutput });
    await expect
      .poll(() => kinds(received).includes("output.ended"), { timeout: 15_000 })
      .toBe(true);
    const connection = await gradiumConnection(scenario);
    expect(connection.apiKey).toBe("fake-gradium");
    const [setup, ...rest] = connection.received;
    expect(setup).toEqual({
      type: "setup",
      model_name: "default",
      voice_id: "vjFyp2BcCyTlUmYb",
      output_format: "pcm_24000",
    });
    // The model's deltas split words, and Gradium joins its text messages with a space: the
    // adapter sends whole words, which joined with single spaces are the text unchanged, and
    // then the end of the text.
    expect(rest.at(-1)).toEqual({ type: "end_of_stream" });
    const textMessages = rest.slice(0, -1);
    expect(new Set(textMessages.map(({ type }) => type))).toEqual(new Set(["text"]));
    const texts = textMessages.map(({ text }) => text ?? "");
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.join(" ")).toBe(spoken(scenario));

    for (const text of texts) expect(text).toBe(text.trim());

    // Every chunk Gradium sent has an odd length; the browser receives the same bytes in order,
    // in whole samples, and the output's end after Gradium's end_of_stream.
    const audio = received.flatMap(({ message }) =>
      message.type === "output.audio" ? [message] : [],
    );

    expect(audio.map(({ sequence }) => sequence)).toEqual(audio.map((_, index) => index));
    const delivered = audio.map(({ audio: chunk }) => bytesOf(chunk));

    for (const chunk of delivered) expect(chunk.length % 2).toBe(0);
    const sent = joined(connection.audio.map(bytesOf));
    expect(sent.length).toBe(4_800 * connection.audio.length);
    expect(joined(delivered)).toEqual(sent);
    const ended = received.find(({ message }) => message.type === "output.ended");
    expect(ended?.at).toBeGreaterThanOrEqual(connection.endSentAt ?? Infinity);
    expect(client.settingsSummary(scenario)?.speechOutput).toEqual({
      provider: "gradium",
      model: "default",
      voice: "Everly",
      language: "en",
    });

    await stop(scenario);
    // Gradium reports no usage: Cascade measures the characters it gave and the audio it got.
    const { result } = await readResult(scenario);
    expect(
      result.runtimeUsage.observations.filter(
        (entry) =>
          Schema.Struct({ componentRole: Schema.String }).pipe(read)(entry).componentRole ===
          "text_to_speech",
      ),
    ).toEqual([
      {
        componentRole: "text_to_speech",
        provider: "gradium",
        model: "default",
        measure: "input_text",
        unit: "character",
        quantity: spoken(scenario).length,
      },
      {
        componentRole: "text_to_speech",
        provider: "gradium",
        model: "default",
        measure: "output_audio",
        unit: "audio_millisecond",
        quantity: (sent.length / 2 / 24_000) * 1_000,
      },
    ]);
    expect(result.runtimeUsage.completeness).toBe("complete");
  }, 60_000);

  it("speaks a French Run with Manon, the French voice of Gradium's catalog", async () => {
    const scenario = "gradium-speaks-french";

    const { received } = await attachLive(scenario, {
      executionSettings: gradiumSpeechOutput,
      language: "fr",
    });

    await expect
      .poll(() => kinds(received).includes("output.ended"), { timeout: 15_000 })
      .toBe(true);
    // Manon's catalog id, `fr-fr` (user, 2026-11-24).
    expect((await gradiumConnection(scenario)).received[0]).toEqual({
      type: "setup",
      model_name: "default",
      voice_id: "p1fSBpcmVWngBqVd",
      output_format: "pcm_24000",
    });
    expect(client.settingsSummary(scenario)?.speechOutput).toEqual({
      provider: "gradium",
      model: "default",
      voice: "Manon",
      language: "fr",
    });
    await stop(scenario);
  }, 60_000);

  it("closes the connection when Stop interrupts synthesis, and delivers nothing after it", async () => {
    const scenario = "gradium-stop";
    const { received } = await attachLive(scenario, { executionSettings: gradiumSpeechOutput });
    await expect
      .poll(() => received.filter(({ message }) => message.type === "output.audio").length, {
        timeout: 15_000,
      })
      .toBeGreaterThan(3);
    await stop(scenario);
    // The text had ended when Stop came. Gradium has no cancel message: the adapter sends
    // nothing more and closes the connection.
    await expect
      .poll(async () => (await gradiumConnection(scenario)).closedAt, { timeout: 10_000 })
      .not.toBeNull();
    expect(new Set((await gradiumConnection(scenario)).received.map(({ type }) => type))).toEqual(
      new Set(["setup", "text", "end_of_stream"]),
    );
    const cancelled = kinds(received).indexOf("output.cancelled");
    expect(cancelled).toBeGreaterThan(0);
    await settle();
    expect(received.slice(cancelled + 1)).toEqual([]);
    expect(kinds(received)).not.toContain("output.ended");
  }, 60_000);

  it("fails the output with Gradium's error code and ends the Run as a Runtime failure", async () => {
    const { failed } = await failedRun("gradium-error", undefined);
    expect(failed?.message).toMatchObject({ type: "output.failed", code: "gradium_error_1011" });
    expect(await records("gradium-error", "cascade.output_failed")).toEqual([
      expect.objectContaining({ code: "gradium_error_1011" }),
    ]);
    expect((await readResult("gradium-error")).result.outcome).toBe("interrupted");
  }, 60_000);

  it.each([
    ["gradium-connection-stall", "stall-next-gradium", "gradium_connection_timeout"],
    ["gradium-ready-stall", "hold-next-gradium-ready", "gradium_connection_timeout"],
    ["gradium-silent", undefined, "gradium_audio_timeout"],
  ])(
    "fails the output at its step's 10 s limit (%s)",
    async (scenario, prepare, code) => {
      const { failed, startedAt } = await failedRun(scenario, prepare);
      expect(failed?.message).toMatchObject({ type: "output.failed", code });
      // The failure came at the limit, not before it.
      expect((failed?.at ?? 0) - startedAt).toBeGreaterThanOrEqual(10_000 - 500);
      expect((failed?.at ?? Infinity) - startedAt).toBeLessThan(10_000 + 3_000);
      expect((await readResult(scenario)).result.outcome).toBe("interrupted");

      // The stalled connection request is abandoned at the provider too.
      if (prepare === "stall-next-gradium") {
        const response = await platform.dispatchFetch("https://probe.test/fakes/abandoned");
        expect(Schema.Array(Schema.String).pipe(read)(await response.json())).toContain(
          "https://api.gradium.ai/api/speech/tts",
        );
      }
    },
    60_000,
  );
});
