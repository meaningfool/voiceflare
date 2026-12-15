/**
 * The participant's language, as Runtime reads it from a Start or an input check, and the
 * languages each provider declares in Runtime's catalog. Runtime checks a language's syntax
 * alone (`invalid_language`); each execution checks it against its providers
 * (`unsupported_language:<tag>`) and, where a provider offers its voices by language, against the
 * voice chosen (`unsupported_voice:<voice>:<tag>`), before any provider work.
 */
import { Result, Schema } from "effect";

/** A language tag's syntax, `/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/` whole. */
const tag = "[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*";

/**
 * A language tag, as BCP 47 writes one: a primary language subtag of 2 or 3 letters, then
 * subtags of letters and digits, such as `en`, `fr` or `en-US`. Syntax only: a word such as
 * `english` is no tag.
 */
export const languageTagSchema = Schema.String.check(Schema.isPattern(new RegExp(`^${tag}$`)));

/**
 * The languages a provider supports, each tag as it declares it, and, for a provider whose voices
 * depend on the language, the voices it offers in each. A tag matches whatever its case.
 */
export const providerLanguagesSchema = Schema.Struct({
  supported: Schema.Array(languageTagSchema).check(Schema.isMinLength(1)),
  voicesByLanguage: Schema.optionalKey(
    Schema.Record(languageTagSchema, Schema.Array(Schema.NonEmptyString)),
  ),
});

export type ProviderLanguages = typeof providerLanguagesSchema.Type;

/** The refusal of a language whose tag is missing or malformed. */
export const invalidLanguageRefusal = "invalid_language";

/** The refusal of a language a provider does not support, such as `unsupported_language:de`. */
export type UnsupportedLanguageRefusal = `unsupported_language:${string}`;

/**
 * The refusal of a voice a provider does not offer in the language, such as
 * `unsupported_voice:Manon:en`.
 */
type UnsupportedVoiceRefusal = `unsupported_voice:${string}:${string}`;

/** Why an execution refuses a language, or a voice in it. */
export type LanguageRefusal = UnsupportedLanguageRefusal | UnsupportedVoiceRefusal;

/** The refusal of a language tag a provider does not support, as the request named it. */
export const unsupportedLanguage = (tag: string): UnsupportedLanguageRefusal =>
  `unsupported_language:${tag}`;

/** An execution's refusal of a language or of a voice in it, as Runtime answers it. */
export const languageRefusalSchema = Schema.String.check(
  Schema.isPattern(
    new RegExp(`^(?:unsupported_language:${tag}|unsupported_voice:[^:\\s]+:${tag})$`),
  ),
);

/**
 * The language a provider takes for `requested`: the supported tag it names, compared without
 * case, such as `fr` for `FR`. When the provider offers its voices by language, `voice` must be
 * one of that language's. Refused with the language, or the voice and the language, as the
 * request named them.
 */
export function checkProviderLanguage(
  languages: ProviderLanguages,
  requested: string,
  voice?: string,
): Result.Result<string, LanguageRefusal> {
  const supported = languages.supported.find(
    (candidate) => candidate.toLowerCase() === requested.toLowerCase(),
  );

  if (supported === undefined) return Result.fail(unsupportedLanguage(requested));
  const voices = languages.voicesByLanguage?.[supported];

  if (voice === undefined || voices === undefined || voices.includes(voice))
    return Result.succeed(supported);
  const refusal: UnsupportedVoiceRefusal = `unsupported_voice:${voice}:${requested}`;

  return Result.fail(refusal);
}
