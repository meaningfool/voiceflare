import { Option, Schema } from "effect";
import { read, loose } from "../../shared/testing/schemaReads.ts";
import { describe, expect, it } from "vitest";
import {
  firstOpportunity,
  providerAdaptersPlatform,
  sendAudio,
} from "./testing/providerAdaptersPlatform.ts";

/**
 * The Run's language on the Soniox STT and TTS adapters, on the real adapters, through the
 * Runtime's interview host on workerd, with the network controlled
 * (`testing/providerAdaptersPlatform.ts`).
 */
const { platform, fakes, attachLive, stop } = providerAdaptersPlatform();

describe("Cascade on Soniox in the Run's language", () => {
  const recognitionSchema = Schema.Array(
    loose({ scenario: Schema.String.pipe(Schema.NullOr), config: Schema.Json }),
  );

  /** The configuration of the scenario's Soniox recognition stream, once its audio named it. */
  async function recognitionConfiguration(scenario: string) {
    await expect
      .poll(async () => {
        const response = await platform.dispatchFetch("https://probe.test/recognition");

        return recognitionSchema
          .pipe(read)(await response.json())
          .find((stream) => stream.scenario === scenario)?.config;
      })
      .toBeDefined();
    const response = await platform.dispatchFetch("https://probe.test/recognition");

    return recognitionSchema
      .pipe(read)(await response.json())
      .find((stream) => stream.scenario === scenario)?.config;
  }

  /** The configuration that opened the scenario's first Soniox synthesis stream. */
  async function synthesisConfiguration(scenario: string) {
    const configuration = loose({ model: Schema.String, language: Schema.String });

    const decode = Schema.decodeUnknownOption(configuration);

    return (await fakes(scenario)).soniox.flatMap((message) => Option.toArray(decode(message)))[0];
  }

  it.each([
    { language: "fr", scenario: "soniox-french" },
    { language: undefined, scenario: "soniox-default-language" },
  ] as const)(
    "recognizes and speaks in the Run's language, English when it names none ($scenario)",
    async ({ language, scenario }) => {
      const { received, socket } = await attachLive(scenario, { language });
      const first = await firstOpportunity(received);
      sendAudio(socket, first.opportunityId, `cmd:say:${scenario}:Les conférences étaient claires`);
      const expected = language ?? "en";
      expect(await recognitionConfiguration(scenario)).toMatchObject({
        model: "stt-rt-v5",
        language_hints: [expected],
      });
      expect(await synthesisConfiguration(scenario)).toMatchObject({
        model: "tts-rt-v2",
        language: expected,
        voice: "Adrian",
      });
      await stop(scenario);
    },
    60_000,
  );
});
