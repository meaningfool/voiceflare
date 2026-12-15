import { Result, Schema } from "effect";
import { expect, it } from "vitest";
import { checkProviderLanguage, languageTagSchema } from "./languages.ts";

/** A provider that hears and speaks English and French with every voice. */
const englishAndFrench = { supported: ["en", "fr"] };

/** A provider whose voices each speak one language, as Gradium's do. */
const voicesByLanguage = {
  supported: ["en", "fr"],
  voicesByLanguage: { en: ["Everly"], fr: ["Manon"] },
};

it("reads a language tag's syntax alone: a primary subtag of 2 or 3 letters, then letters and digits", () => {
  const isTag = Schema.is(languageTagSchema);

  for (const tag of ["en", "FR", "yue", "en-US", "zh-Hant-TW", "es-419", "de-CH-1996"])
    expect(isTag(tag)).toBe(true);

  for (const value of [
    "",
    "e",
    "english",
    "en_US",
    "en-",
    "-en",
    "en--US",
    "en-abcdefghi",
    "fr FR",
  ])
    expect(isTag(value)).toBe(false);
});

it("takes a language a provider supports, whatever its case, as the provider names it", () => {
  for (const [requested, supported] of [
    ["en", "en"],
    ["FR", "fr"],
    ["Fr", "fr"],
  ] as const)
    expect(checkProviderLanguage(englishAndFrench, requested)).toEqual(Result.succeed(supported));
});

it("refuses a language a provider does not support, an exact tag of its own aside, naming it as requested", () => {
  for (const requested of ["de", "fr-FR", "EN-us"])
    expect(checkProviderLanguage(englishAndFrench, requested)).toEqual(
      Result.fail(`unsupported_language:${requested}`),
    );
});

it("refuses a voice a provider does not offer in the language, naming both as requested, and takes one it does", () => {
  expect(checkProviderLanguage(voicesByLanguage, "FR", "Manon")).toEqual(Result.succeed("fr"));
  expect(checkProviderLanguage(voicesByLanguage, "en", "Everly")).toEqual(Result.succeed("en"));
  expect(checkProviderLanguage(voicesByLanguage, "FR", "Everly")).toEqual(
    Result.fail("unsupported_voice:Everly:FR"),
  );
  expect(checkProviderLanguage(voicesByLanguage, "en", "Manon")).toEqual(
    Result.fail("unsupported_voice:Manon:en"),
  );
  // The language comes first: a voice in a language the provider does not support is refused
  // for the language.
  expect(checkProviderLanguage(voicesByLanguage, "de", "Manon")).toEqual(
    Result.fail("unsupported_language:de"),
  );
  // Every voice of a provider that does not offer its voices by language speaks each language.
  expect(checkProviderLanguage(englishAndFrench, "fr", "marin")).toEqual(Result.succeed("fr"));
});
