import { describe, expect, it } from "vitest";
import type { LabCascadeProviderOptions } from "../data/cascadeProviderOptions";
import {
  applyLabCascadeChange,
  createLabCascadeChoices,
  labCascadeChoicesAmong,
  labCascadeExecutionSettings,
  offeredLabCascadeOptions,
  type LabCascadeChange,
} from "./labCascadeSettings";

// The preselected speech input declares Gradium's turn rule, so a Start can differ from its
// defaults by a turn value alone.
const options: LabCascadeProviderOptions = {
  speechInput: [
    {
      provider: "gradium",
      lists: { model: { values: ["default"], default: "default" } },
      numbers: {
        turnHorizon: { values: [0.5, 1, 2, 3], default: 2 },
        turnThreshold: { minimum: 0, maximum: 1, integer: false, default: 0.5 },
        turnSteps: { minimum: 1, maximum: 10, integer: true, default: 3 },
      },
    },
  ],
  languageModel: [{ provider: "openai", lists: {}, numbers: {} }],
  speechOutput: [{ provider: "soniox", lists: {}, numbers: {} }],
};

const turn = (setting: LabCascadeChange["setting"], value: string): LabCascadeChange => ({
  component: "speechInput",
  setting,
  value,
});

describe("Lab's Cascade turn settings", () => {
  // Runtime chooses no provider, so a Start names each one even on its defaults.
  it("sends every component's provider with its settings while every value is its default", () => {
    const preselected = createLabCascadeChoices(options);
    const unchanged = applyLabCascadeChange(options, preselected, turn("turnSteps", "3"));
    expect(labCascadeExecutionSettings(unchanged)).toEqual({
      speechInput: {
        provider: "gradium",
        model: "default",
        turnHorizon: 2,
        turnThreshold: 0.5,
        turnSteps: 3,
      },
      languageModel: { provider: "openai" },
      speechOutput: { provider: "soniox" },
    });
  });

  it("sends the turn value chosen beside the provider's other settings", () => {
    const preselected = createLabCascadeChoices(options);
    const choices = applyLabCascadeChange(options, preselected, turn("turnThreshold", "0.8"));
    expect(labCascadeExecutionSettings(choices).speechInput).toEqual({
      provider: "gradium",
      model: "default",
      turnHorizon: 2,
      turnThreshold: 0.8,
      turnSteps: 3,
    });
  });

  it.each([
    ["a horizon outside its values", turn("turnHorizon", "1.5")],
    ["a threshold above its maximum", turn("turnThreshold", "1.01")],
    ["a threshold below its minimum", turn("turnThreshold", "-0.1")],
    ["steps above the maximum", turn("turnSteps", "11")],
    ["steps below the minimum", turn("turnSteps", "0")],
    ["a fractional step count", turn("turnSteps", "2.5")],
    ["an empty value", turn("turnThreshold", "")],
    ["a value that is not a number", turn("turnThreshold", "high")],
    [
      "a turn setting the provider does not declare",
      { ...turn("turnSteps", "4"), component: "languageModel" as const },
    ],
  ])("changes nothing for %s", (_, change) => {
    const preselected = createLabCascadeChoices(options);
    expect(applyLabCascadeChange(options, preselected, change)).toBe(preselected);
  });
});

describe("Lab's offered Cascade providers", () => {
  const declared: LabCascadeProviderOptions = {
    speechInput: [
      { provider: "soniox", lists: {}, numbers: {} },
      { provider: "gradium", lists: {}, numbers: {} },
    ],
    languageModel: [
      { provider: "cerebras", lists: {}, numbers: {} },
      { provider: "openai", lists: {}, numbers: {} },
    ],
    speechOutput: [
      { provider: "soniox", lists: {}, numbers: {} },
      { provider: "gradium", lists: {}, numbers: {} },
    ],
  };

  const providers = (offered: LabCascadeProviderOptions | null) =>
    offered === null
      ? null
      : {
          speechInput: offered.speechInput.map(({ provider }) => provider),
          languageModel: offered.languageModel.map(({ provider }) => provider),
          speechOutput: offered.speechOutput.map(({ provider }) => provider),
        };

  it("offers only the providers Runtime can run each component on, and preselects the first", () => {
    const runnable = {
      speechInput: ["gradium"],
      languageModel: ["openai"],
      speechOutput: ["gradium"],
    };

    const offered = offeredLabCascadeOptions(declared, (component) => runnable[component], "en");
    expect(providers(offered)).toEqual(runnable);

    if (offered === null) throw new Error("Cascade offers no provider");
    expect(labCascadeExecutionSettings(createLabCascadeChoices(offered))).toEqual({
      speechInput: { provider: "gradium" },
      languageModel: { provider: "openai" },
      speechOutput: { provider: "gradium" },
    });
  });

  it("offers every provider of a component Runtime places no requirement on, as on stand-ins", () => {
    expect(providers(offeredLabCascadeOptions(declared, () => undefined, "en"))).toEqual({
      speechInput: ["soniox", "gradium"],
      languageModel: ["cerebras", "openai"],
      speechOutput: ["soniox", "gradium"],
    });
  });

  it("offers nothing when Runtime can run a component on none of its providers", () => {
    const runnable = { speechInput: [], languageModel: ["openai"], speechOutput: ["gradium"] };
    expect(offeredLabCascadeOptions(declared, (component) => runnable[component], "en")).toBeNull();
  });
});

describe("Lab's Cascade voices in the Run's language", () => {
  // Gradium's voices each speak one language; Soniox's list names none.
  const byLanguage: LabCascadeProviderOptions = {
    speechInput: [
      {
        provider: "gradium",
        lists: {},
        numbers: { turnSteps: { minimum: 1, maximum: 10, integer: true, default: 3 } },
      },
    ],
    languageModel: [{ provider: "openai", lists: {}, numbers: {} }],
    speechOutput: [
      {
        provider: "gradium",
        lists: {
          model: { values: ["default"], default: "default" },
          voice: {
            values: ["Everly", "Manon"],
            default: "Everly",
            languages: {
              en: { values: ["Everly"], default: "Everly" },
              fr: { values: ["Manon"], default: "Manon" },
            },
          },
        },
        numbers: {},
      },
      {
        provider: "soniox",
        lists: { voice: { values: ["Adrian", "Nina"], default: "Adrian" } },
        numbers: {},
      },
    ],
  };

  const offeredIn = (language: string) => {
    const offered = offeredLabCascadeOptions(byLanguage, () => undefined, language);

    if (offered === null) throw new Error("Cascade offers no provider");

    return offered;
  };

  it("offers and preselects the voice of the Run's language", () => {
    const voices = (language: string) =>
      offeredIn(language).speechOutput.map(({ provider, lists }) => [provider, lists.voice]);

    expect(voices("fr")).toEqual([
      ["gradium", { values: ["Manon"], default: "Manon" }],
      ["soniox", { values: ["Adrian", "Nina"], default: "Adrian" }],
    ]);
    expect(voices("en")[0]).toEqual(["gradium", { values: ["Everly"], default: "Everly" }]);
    expect(
      labCascadeExecutionSettings(createLabCascadeChoices(offeredIn("fr"))).speechOutput,
    ).toEqual({ provider: "gradium", model: "default", voice: "Manon" });
  });

  it("moves a voice chosen in one language to the other language's, keeping every other choice", () => {
    const english = offeredIn("en");

    const chosen = applyLabCascadeChange(english, createLabCascadeChoices(english), {
      component: "speechInput",
      setting: "turnSteps",
      value: "6",
    });

    const french = labCascadeChoicesAmong(offeredIn("fr"), chosen);
    expect(labCascadeExecutionSettings(french)).toEqual({
      speechInput: { provider: "gradium", turnSteps: 6 },
      languageModel: { provider: "openai" },
      speechOutput: { provider: "gradium", model: "default", voice: "Manon" },
    });
    expect(labCascadeChoicesAmong(english, french).speechOutput.settings.voice).toBe("Everly");
  });

  it("offers no provider none of whose voices speaks the Run's language", () => {
    const [gradium, soniox] = byLanguage.speechOutput;

    if (gradium === undefined || soniox === undefined) throw new Error("Missing speech output");

    const englishOnly = {
      ...gradium,
      lists: {
        voice: {
          values: ["Everly"],
          default: "Everly",
          languages: { en: { values: ["Everly"], default: "Everly" } },
        },
      },
    };

    const offered = offeredLabCascadeOptions(
      { ...byLanguage, speechOutput: [englishOnly, soniox] },
      () => undefined,
      "fr",
    );

    expect(offered?.speechOutput.map(({ provider }) => provider)).toEqual(["soniox"]);
  });
});
