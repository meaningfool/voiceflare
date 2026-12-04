import { describe, expect, it } from "vitest";
import type { ExecutionSettingsJson as ConversationCallbackJson } from "../../runtime/nativeContracts.ts";
import {
  decodeCascadeSessionSettings,
  prepareCascadeSettings,
  summarizeCascadeSettings,
} from "./preparedSession.ts";
import { unsupportedCascadeLanguage } from "./settings.ts";

/** A start's settings that name Soniox, Cerebras and Soniox and give no other setting. */
const named = {
  languageModel: { provider: "cerebras" },
  speechInput: { provider: "soniox" },
  speechOutput: { provider: "soniox" },
} as const;

/**
 * Those providers with each of their defaults, which such a start uses, both speech providers in
 * the Run's language, English when the Run names none.
 */
const namedDefaults = {
  languageModel: { provider: "cerebras", model: "qwen-3.8-27b" },
  speechInput: {
    provider: "soniox",
    model: "stt-rt-v5",
    endpointSensitivity: -0.3,
    maxEndpointDelayMs: null,
    endpointLatencyAdjustmentLevel: null,
    language: "en",
  },
  speechOutput: { provider: "soniox", model: "tts-rt-v2", voice: "Adrian", language: "en" },
};

/**
 * Every Soniox and Cerebras setting, each away from its default where its list allows another,
 * in groups that name no provider: as #1020 stored them.
 */
const everySettingUnnamed = {
  languageModel: { model: "qwen-3.8-27b" },
  speechInput: {
    model: "stt-rt-v6",
    endpointSensitivity: 0.5,
    maxEndpointDelayMs: 2_500,
    endpointLatencyAdjustmentLevel: 2,
  },
  speechOutput: { model: "tts-rt-v2", voice: "Nina" },
} as const;

/** The same settings, each group naming its provider, as a start gives them. */
const everySetting = {
  languageModel: { provider: "cerebras", ...everySettingUnnamed.languageModel },
  speechInput: { provider: "soniox", ...everySettingUnnamed.speechInput },
  speechOutput: { provider: "soniox", ...everySettingUnnamed.speechOutput },
} as const;

/** Those settings as an English Run uses them. */
const everySettingInEnglish = {
  ...everySetting,
  speechInput: { ...everySetting.speechInput, language: "en" },
  speechOutput: { ...everySetting.speechOutput, language: "en" },
} as const;

/** Gradium speech-input settings a start may give, valid or not, beside its provider. */
type GradiumSpeechInputGiven = Readonly<
  Partial<
    Record<
      | "model"
      | "delayInFrames"
      | "turnHorizon"
      | "turnThreshold"
      | "turnSteps"
      | "endpointSensitivity",
      string | number
    >
  >
>;

/** The Cascade kit's settings preparation, which the registry gives every Cascade pair. */
describe("Cascade settings preparation", () => {
  const prepare = (
    reasoningEffort: Parameters<typeof prepareCascadeSettings>[1]["reasoningEffort"],
    requested?: ConversationCallbackJson,
    language?: Parameters<typeof prepareCascadeSettings>[1]["language"],
  ) =>
    prepareCascadeSettings(
      "cascade-v1/test",
      requested === undefined ? { reasoningEffort } : { reasoningEffort, requested, language },
    );

  it("uses each named provider's defaults when the start gives no other setting", () => {
    expect(prepare("low", named)).toEqual({
      combination: "cascade-v1/test",
      reasoning: { effort: "low" },
      toolChoice: "auto",
      maxOutputTokens: "inf",
      providers: namedDefaults,
    });
  });

  it("refuses a start that does not name a provider for every component", () => {
    const { speechOutput: _speechOutput, ...withoutSpeechOutput } = named;

    for (const requested of [
      undefined,
      {},
      withoutSpeechOutput,
      { ...named, speechInput: {} },
      { ...named, languageModel: { model: "qwen-3.8-27b" } },
      { ...named, speechOutput: { voice: "Nina" } },
    ])
      expect(() => prepare("low", requested)).toThrow("invalid_execution_settings");
  });

  it("sends a requested reasoning effort, and none for `none` or no request", () => {
    expect(prepare("none", named).reasoning).toBeNull();
    expect(prepare(null, named).reasoning).toBeNull();
  });

  it("uses each setting the start gives, and its provider's default for each one left out", () => {
    expect(prepare(null, everySetting).providers).toEqual(everySettingInEnglish);
    expect(
      prepare(null, { ...named, speechInput: { provider: "soniox", maxEndpointDelayMs: 500 } })
        .providers,
    ).toEqual({
      ...namedDefaults,
      speechInput: { ...namedDefaults.speechInput, maxEndpointDelayMs: 500 },
    });
    expect(
      prepare(null, {
        ...named,
        speechInput: {
          provider: "soniox",
          endpointSensitivity: -1,
          endpointLatencyAdjustmentLevel: 3,
        },
        speechOutput: { provider: "soniox", voice: "Daniel" },
      }).providers,
    ).toEqual({
      ...namedDefaults,
      speechInput: {
        ...namedDefaults.speechInput,
        endpointSensitivity: -1,
        endpointLatencyAdjustmentLevel: 3,
      },
      speechOutput: { provider: "soniox", model: "tts-rt-v2", voice: "Daniel", language: "en" },
    });
  });

  it("uses the provider each group names, with that provider's own defaults", () => {
    expect(prepare("low", { ...named, languageModel: { provider: "openai" } })).toMatchObject({
      reasoning: { effort: "low" },
      providers: {
        ...namedDefaults,
        languageModel: { provider: "openai", model: "gpt-5.4-mini-2026-03-17" },
      },
    });
    expect(
      prepare(null, {
        speechInput: { provider: "gradium" },
        languageModel: { provider: "openai" },
        speechOutput: { provider: "gradium" },
      }).providers,
    ).toEqual({
      speechInput: {
        provider: "gradium",
        model: "default",
        delayInFrames: 10,
        turnHorizon: 2,
        turnThreshold: 0.5,
        turnSteps: 3,
        language: "en",
      },
      languageModel: { provider: "openai", model: "gpt-5.4-mini-2026-03-17" },
      speechOutput: { provider: "gradium", model: "default", voice: "Everly", language: "en" },
    });
  });

  it("gives both speech providers the Run's language, which no group can set", () => {
    for (const speechInput of [{ provider: "soniox" }, { provider: "gradium" }] as const) {
      const { providers } = prepare(null, { ...named, speechInput }, "fr");
      expect(providers.speechInput.language).toBe("fr");
      expect(providers.speechOutput.language).toBe("fr");
      expect(providers.languageModel).toEqual(namedDefaults.languageModel);
    }

    expect(prepare(null, named, "en").providers).toEqual(namedDefaults);

    for (const group of ["speechInput", "speechOutput"] as const)
      expect(() =>
        prepare(null, { ...named, [group]: { ...named[group], language: "fr" } }, "fr"),
      ).toThrow("invalid_execution_settings");
  });

  it("speaks a Run on Gradium with its language's voice, and refuses a voice of another language, naming both", () => {
    const onGradium = (speechOutput: Readonly<{ voice?: "Everly" | "Manon" }>) =>
      ({
        speechInput: { provider: "gradium" },
        languageModel: { provider: "openai" },
        speechOutput: { provider: "gradium", ...speechOutput },
      }) as const;

    // The user's voices: Everly in English, Manon in French (2026-11-24).
    for (const [language, voice] of [
      ["en", "Everly"],
      ["fr", "Manon"],
    ] as const) {
      const prepared = prepare(null, onGradium({}), language);
      const { providers } = prepared;
      expect(providers.speechOutput).toEqual({
        provider: "gradium",
        model: "default",
        voice,
        language,
      });
      expect(unsupportedCascadeLanguage(providers)).toBeNull();
      // Runtime reads the voice back as it stored it.
      expect(decodeCascadeSessionSettings(JSON.parse(JSON.stringify(prepared)))).toEqual(prepared);
      expect(
        unsupportedCascadeLanguage(prepare(null, onGradium({ voice }), language).providers),
      ).toBeNull();
    }

    expect(
      unsupportedCascadeLanguage(prepare(null, onGradium({ voice: "Everly" }), "fr").providers),
    ).toBe("unsupported_voice:Everly:fr");
    expect(
      unsupportedCascadeLanguage(prepare(null, onGradium({ voice: "Manon" }), "en").providers),
    ).toBe("unsupported_voice:Manon:en");

    // Soniox's voices name no language: each speaks the Run's.
    expect(
      unsupportedCascadeLanguage(
        prepare(null, { ...named, speechOutput: { provider: "soniox", voice: "Nina" } }, "fr")
          .providers,
      ),
    ).toBeNull();
  });

  it("decides Gradium speech input's turn rule from its defaults and the settings given", () => {
    const gradium = {
      provider: "gradium",
      model: "default",
      delayInFrames: 10,
      turnHorizon: 2,
      turnThreshold: 0.5,
      turnSteps: 3,
      language: "en",
    };

    const onGradium = (speechInput: GradiumSpeechInputGiven) =>
      prepare(null, { ...named, speechInput: { provider: "gradium", ...speechInput } });

    expect(onGradium({}).providers).toEqual({ ...namedDefaults, speechInput: gradium });
    const given = { delayInFrames: 48, turnHorizon: 0.5, turnThreshold: 0, turnSteps: 10 };
    expect(onGradium(given).providers.speechInput).toEqual({ ...gradium, ...given });

    for (const speechInput of [
      { delayInFrames: 9 },
      { delayInFrames: "10" },
      { turnHorizon: 1.5 },
      { turnThreshold: -0.1 },
      { turnThreshold: 1.1 },
      { turnSteps: 0 },
      { turnSteps: 11 },
      { turnSteps: 2.5 },
      { model: "stt-rt-v5" },
      { endpointSensitivity: 0 },
    ])
      expect(() => onGradium(speechInput)).toThrow("invalid_execution_settings");
  });

  it("refuses an unknown setting and every value outside its list or range", () => {
    const refused = (requested: ConversationCallbackJson) => () => prepare(null, requested);
    const input = everySetting.speechInput;
    const output = everySetting.speechOutput;

    for (const requested of [
      { ...everySetting, reasoning: "low" },
      { ...everySetting, languageModel: { provider: "cerebras", model: "gpt-5.5" } },
      {
        ...everySetting,
        languageModel: { provider: "openai", model: "gpt-5.4-mini-2026-03-17", temperature: 1 },
      },
      { ...everySetting, speechInput: { ...input, model: "stt-async-v6" } },
      { ...everySetting, speechInput: { ...input, endpointSensitivity: -1.1 } },
      { ...everySetting, speechInput: { ...input, endpointSensitivity: 1.1 } },
      { ...everySetting, speechInput: { ...input, endpointSensitivity: "-0.3" } },
      { ...everySetting, speechInput: { ...input, maxEndpointDelayMs: 499 } },
      { ...everySetting, speechInput: { ...input, maxEndpointDelayMs: 3_001 } },
      { ...everySetting, speechInput: { ...input, maxEndpointDelayMs: 1_000.5 } },
      { ...everySetting, speechInput: { ...input, maxEndpointDelayMs: null } },
      { ...everySetting, speechInput: { ...input, endpointLatencyAdjustmentLevel: -1 } },
      { ...everySetting, speechInput: { ...input, endpointLatencyAdjustmentLevel: 4 } },
      { ...everySetting, speechInput: { ...input, endpointLatencyAdjustmentLevel: 1.5 } },
      { ...everySetting, speechInput: { ...input, languageHints: ["fr"] } },
      { ...everySetting, speechOutput: { ...output, model: "tts-rt-v1" } },
      { ...everySetting, speechOutput: { ...output, voice: "nina" } },
      { ...everySetting, speechOutput: { ...output, language: "fr" } },
      { ...everySetting, speechOutput: null },
      // A provider that is not registered for its component, or not named exactly.
      { ...everySetting, speechInput: { provider: "cerebras" } },
      { ...everySetting, languageModel: { provider: "anthropic" } },
      { ...everySetting, speechOutput: { provider: "openai" } },
      { ...everySetting, speechInput: { ...input, provider: "Soniox" } },
      { ...everySetting, speechInput: { ...input, provider: null } },
      // A field that is not the chosen provider's.
      { ...everySetting, speechInput: { provider: "soniox", voice: "Nina" } },
      { ...everySetting, languageModel: { provider: "openai", voice: "Adrian" } },
      { ...everySetting, speechOutput: { provider: "soniox", endpointSensitivity: 0 } },
      { model: "gpt-realtime-2.1", voice: "marin" },
      [],
      "cascade",
      null,
    ])
      expect(refused(requested)).toThrow("invalid_execution_settings");
  });

  it("reads a start's settings as JSON: an inherited field is not a setting", () => {
    const inherited = {};
    Object.setPrototypeOf(inherited, named);
    expect(() => prepare(null, inherited)).toThrow("invalid_execution_settings");
    const nested = { ...named, speechOutput: { provider: "soniox", model: "tts-rt-v2" } };
    Object.setPrototypeOf(nested.speechOutput, { voice: "Nina", extra: true });
    expect(prepare(null, nested).providers).toEqual(namedDefaults);
  });

  it("reads back only the settings it prepared, as Runtime stored them", () => {
    const prepared = prepare("low", everySetting);
    expect(decodeCascadeSessionSettings(JSON.parse(JSON.stringify(prepared)))).toEqual(prepared);
    const { providers } = prepared;

    for (const invalid of [
      {
        ...prepared,
        providers: {
          ...providers,
          speechInput: { ...providers.speechInput, provider: "cerebras" },
        },
      },
      { ...prepared, providers: { ...providers, languageModel: { provider: "openai" } } },
      { ...prepared, model: "cascade-v1/test" },
      { ...prepared, providers: undefined },
      { ...prepared, providers: { ...providers, extra: true } },
      { ...prepared, providers: { ...providers, languageModel: { model: 5 } } },
      {
        ...prepared,
        providers: {
          ...providers,
          speechInput: { ...providers.speechInput, endpointSensitivity: "-0.3" },
        },
      },
      {
        ...prepared,
        providers: { ...providers, speechInput: { model: providers.speechInput.model } },
      },
      { ...prepared, providers: { ...providers, speechOutput: { model: "tts-rt-v2" } } },
      {
        ...prepared,
        providers: { ...providers, speechInput: { ...providers.speechInput, language: "de" } },
      },
      null,
    ])
      expect(() => decodeCascadeSessionSettings(invalid)).toThrow();
  });

  it("reads settings stored before groups named their provider as the providers #1020 used", () => {
    // A Run's prepared settings as #1020 stored them: no group names its provider, the
    // language model was OpenAI Responses, and the speech providers had no language: English.
    const providers = {
      languageModel: { model: "gpt-5.4-mini-2026-03-17" },
      speechInput: everySettingUnnamed.speechInput,
      speechOutput: everySettingUnnamed.speechOutput,
    };

    const stored = {
      combination: "cascade-v1/test",
      reasoning: null,
      toolChoice: "auto",
      maxOutputTokens: "inf",
      providers,
    };

    expect(decodeCascadeSessionSettings(stored)).toEqual({
      ...stored,
      providers: {
        languageModel: { provider: "openai", ...providers.languageModel },
        speechInput: everySettingInEnglish.speechInput,
        speechOutput: everySettingInEnglish.speechOutput,
      },
    });
  });

  it("summarizes the settings for the Run's diagnostics, with each provider and what it used", () => {
    expect(summarizeCascadeSettings(prepare("low", named))).toEqual({
      model: "cascade-v1/test",
      maxOutputTokens: "inf",
      reasoningEffort: "low",
      ...namedDefaults,
    });
    expect(summarizeCascadeSettings(prepare(null, everySetting))).toEqual({
      model: "cascade-v1/test",
      maxOutputTokens: "inf",
      ...everySettingInEnglish,
    });
  });
});
