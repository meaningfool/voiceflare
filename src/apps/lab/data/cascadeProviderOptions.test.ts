import { describe, expect, it } from "vitest";
import { createLabCascadeProviderOptionsStore } from "./cascadeProviderOptions";

/** The page's read of Lab's Cascade providers, given Lab's answer. */
const load = (answer: unknown) =>
  createLabCascadeProviderOptionsStore("https://lab.example", () =>
    Promise.resolve(Response.json(answer)),
  ).load();

const soniox = {
  provider: "soniox",
  lists: {
    model: { values: ["tts-rt-v2"], default: "tts-rt-v2" },
    voice: { values: ["Adrian", "Nina"], default: "Adrian" },
  },
  numbers: {},
};

const turnRule = {
  turnHorizon: { values: [0.5, 1, 2, 3], default: 2 },
  turnThreshold: { minimum: 0, maximum: 1, integer: false, default: 0.5 },
  turnSteps: { minimum: 1, maximum: 10, integer: true, default: 3 },
};

const gradium = { provider: "gradium", lists: {}, numbers: turnRule };

// Gradium's voices each speak one language, and the list names them by language.
const gradiumVoices = {
  values: ["Everly", "Manon"],
  default: "Everly",
  languages: {
    en: { values: ["Everly"], default: "Everly" },
    fr: { values: ["Manon"], default: "Manon" },
  },
};

const gradiumOutput = { provider: "gradium", lists: { voice: gradiumVoices }, numbers: {} };

const valid = {
  speechInput: [{ provider: "soniox", lists: {}, numbers: {} }, gradium],
  languageModel: [
    { provider: "openai", lists: { model: { values: ["m"], default: "m" } }, numbers: {} },
  ],
  speechOutput: [soniox, gradiumOutput],
};

const withLanguages = (
  languages: Partial<Record<"en" | "fr", object>> | readonly (readonly string[])[],
) => ({
  ...valid,
  speechOutput: [{ ...gradiumOutput, lists: { voice: { ...gradiumVoices, languages } } }],
});

const withTurn = (numbers: Partial<Record<keyof typeof turnRule | "delayInFrames", object>>) => ({
  ...valid,
  speechInput: [{ ...gradium, numbers: { ...turnRule, ...numbers } }],
});

describe("Lab Worker's Cascade providers, as the page reads them", () => {
  it("returns each component's providers, their listed settings and their numeric settings", async () => {
    await expect(load(valid)).resolves.toEqual(valid);
  });

  it.each([
    ["a missing component", { speechInput: valid.speechInput, languageModel: valid.languageModel }],
    ["a component with no provider", { ...valid, speechInput: [] }],
    ["a provider without a name", { ...valid, speechInput: [{ lists: {}, numbers: {} }] }],
    [
      "a provider named by a number",
      { ...valid, speechInput: [{ provider: 1, lists: {}, numbers: {} }] },
    ],
    ["a provider without lists", { ...valid, speechInput: [{ provider: "soniox", numbers: {} }] }],
    ["a provider without numbers", { ...valid, speechInput: [{ provider: "soniox", lists: {} }] }],
    [
      "a numeric default outside its values",
      withTurn({ turnHorizon: { values: [1, 2], default: 3 } }),
    ],
    ["an empty numeric list", withTurn({ turnHorizon: { values: [], default: 2 } })],
    ["a numeric list of text", withTurn({ turnHorizon: { values: ["2"], default: "2" } })],
    [
      "a default below the minimum",
      withTurn({ turnThreshold: { minimum: 0, maximum: 1, integer: false, default: -0.5 } }),
    ],
    [
      "a default above the maximum",
      withTurn({ turnSteps: { minimum: 1, maximum: 10, integer: true, default: 11 } }),
    ],
    [
      "a minimum that is not below the maximum",
      withTurn({ turnThreshold: { minimum: 1, maximum: 1, integer: false, default: 1 } }),
    ],
    [
      "a fractional default for a whole-number setting",
      withTurn({ turnSteps: { minimum: 1, maximum: 10, integer: true, default: 2.5 } }),
    ],
    [
      "a range without its integer flag",
      withTurn({ turnSteps: { minimum: 1, maximum: 10, default: 3 } }),
    ],
    [
      "a range with a limit given as text",
      withTurn({ turnSteps: { minimum: "1", maximum: 10, integer: true, default: 3 } }),
    ],
    [
      "a numeric setting with both values and limits",
      withTurn({
        turnHorizon: { values: [2], minimum: 0, maximum: 3, integer: false, default: 2 },
      }),
    ],
    [
      "a numeric setting the page does not offer",
      withTurn({ delayInFrames: { values: [10], default: 10 } }),
    ],
    ["a provider listed twice", { ...valid, speechOutput: [soniox, soniox] }],
    [
      "a default outside its values",
      {
        ...valid,
        speechOutput: [{ ...soniox, lists: { voice: { values: ["Nina"], default: "X" } } }],
      },
    ],
    [
      "an empty list",
      { ...valid, speechOutput: [{ ...soniox, lists: { voice: { values: [], default: "X" } } }] },
    ],
    [
      "a listed value that is not text",
      { ...valid, speechOutput: [{ ...soniox, lists: { voice: { values: [3], default: 3 } } }] },
    ],
    [
      "a setting the page does not offer",
      {
        ...valid,
        speechOutput: [{ ...soniox, lists: { speed: { values: ["1"], default: "1" } } }],
      },
    ],
    [
      "a language's voice that is not among the voices",
      withLanguages({ fr: { values: ["Claire"], default: "Claire" } }),
    ],
    [
      "a language's default outside its voices",
      withLanguages({ fr: { values: ["Manon"], default: "Everly" } }),
    ],
    ["a language with no voice", withLanguages({ fr: { values: [], default: "Manon" } })],
    ["languages given as a list", withLanguages([["fr", "Manon"]])],
    [
      "a model list by language",
      {
        ...valid,
        languageModel: [{ provider: "openai", lists: { model: gradiumVoices }, numbers: {} }],
      },
    ],
    ["an unknown component", { ...valid, vision: [] }],
  ])("rejects %s", async (_, value) => {
    await expect(load(value)).rejects.toThrow("invalid response");
  });
});
