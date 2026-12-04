import { Context, Effect, Schema } from "effect";
import type { ReasoningEffort } from "../../runtime/nativeContracts.ts";
import type { RuntimeLanguage } from "../../shared/contracts/runtimeStart.ts";
import {
  cerebrasChatCompletionsGivenSettings,
  cerebrasChatCompletionsProvider,
  cerebrasChatCompletionsSettings,
} from "./cerebrasChatCompletions.ts";
import {
  gradiumSpeechInputGivenSettings,
  gradiumSpeechInputProvider,
  gradiumSpeechInputSettings,
} from "./gradiumSpeechInput.ts";
import {
  gradiumSpeechOutputGivenSettings,
  gradiumSpeechOutputProvider,
  gradiumSpeechOutputSettings,
} from "./gradiumSpeechOutput.ts";
import {
  openAiResponsesGivenSettings,
  openAiResponsesProvider,
  openAiResponsesSettings,
} from "./openaiResponses.ts";
import {
  sonioxSpeechInputGivenSettings,
  sonioxSpeechInputProvider,
  sonioxSpeechInputSettings,
} from "./sonioxSpeechInput.ts";
import {
  sonioxSpeechOutputGivenSettings,
  sonioxSpeechOutputProvider,
  sonioxSpeechOutputSettings,
} from "./sonioxSpeechOutput.ts";

/**
 * The settings Cascade accepts at Start: one group per component, each naming its provider in
 * `provider`, with that provider's own settings beside it, as each provider declares them next
 * to its adapter. Endpoint detection and the audio formats stay fixed: the media profile owns
 * the formats. The language is the Run's, the Start's top-level `language`, never a group's:
 * both speech groups take it.
 */

/**
 * Each component's registered providers, each declared in its own module, in the order Lab lists
 * them. A Start names one provider per component; none is a default (#1198).
 */
export const cascadeProviderDeclarations = Object.freeze({
  speechInput: Object.freeze([sonioxSpeechInputProvider, gradiumSpeechInputProvider] as const),
  languageModel: Object.freeze([cerebrasChatCompletionsProvider, openAiResponsesProvider] as const),
  speechOutput: Object.freeze([sonioxSpeechOutputProvider, gradiumSpeechOutputProvider] as const),
});

const { speechInput, languageModel, speechOutput } = cascadeProviderDeclarations;

/**
 * The provider a group stored before groups named their provider (#1020) was stored for: such a
 * group, without `provider`, reads as this provider's.
 */
const storedUnnamed = <const Provider extends string>(provider: Provider) =>
  Schema.Literal(provider).pipe(Schema.withDecodingDefaultKey(Effect.succeed(provider)));

/**
 * Cascade's execution settings, which a start request carries as opaque data. Every group is
 * required and names its provider; each other setting may be left out and takes that provider's
 * default. A missing group or `provider`, an unknown provider, a value outside its list or range,
 * or any other field, is refused before provider work: its decoder refuses any field it does
 * not declare.
 */
export const cascadeExecutionSettingsSchema = Schema.Struct({
  languageModel: Schema.Union([cerebrasChatCompletionsGivenSettings, openAiResponsesGivenSettings]),
  speechInput: Schema.Union([sonioxSpeechInputGivenSettings, gradiumSpeechInputGivenSettings]),
  speechOutput: Schema.Union([sonioxSpeechOutputGivenSettings, gradiumSpeechOutputGivenSettings]),
});

export type CascadeExecutionSettings = typeof cascadeExecutionSettingsSchema.Type;

/**
 * The settings a Cascade session's providers use: each component's provider and every one of
 * its settings decided. Runtime stores them with the Run; a group stored before groups named
 * their provider (#1020) reads as the provider #1020 stored it for: Soniox, OpenAI Responses and
 * Soniox. A Start must name every group's provider. Its decoder refuses any field a group's
 * provider does not declare.
 */
export const cascadeProviderSettingsSchema = Schema.Struct({
  languageModel: Schema.Union([
    cerebrasChatCompletionsSettings,
    Schema.Struct({ ...openAiResponsesSettings.fields, provider: storedUnnamed("openai") }),
  ]),
  speechInput: Schema.Union([
    Schema.Struct({ ...sonioxSpeechInputSettings.fields, provider: storedUnnamed("soniox") }),
    gradiumSpeechInputSettings,
  ]),
  speechOutput: Schema.Union([
    Schema.Struct({ ...sonioxSpeechOutputSettings.fields, provider: storedUnnamed("soniox") }),
    gradiumSpeechOutputSettings,
  ]),
});

export type CascadeProviderSettingsValue = typeof cascadeProviderSettingsSchema.Type;

const decodeProviderSettings = Schema.decodeUnknownSync(cascadeProviderSettingsSchema, {
  onExcessProperty: "error",
});

/** The declaration of the provider a group names; a decoded group names a registered one. */
function declarationOf<Declaration extends Readonly<{ provider: string }>>(
  declarations: readonly Declaration[],
  provider: string,
): Declaration {
  const declaration = declarations.find((candidate) => candidate.provider === provider);

  if (declaration === undefined) throw new Error(`cascade_provider_unregistered:${provider}`);

  return declaration;
}

/** A speech output's voices, by the language each speaks, where its voices each speak one. */
type VoicesByLanguage = Readonly<{
  provider: string;
  voiceLanguages?: Readonly<Record<string, RuntimeLanguage>>;
}>;

/**
 * The voice a speech output speaks a language with when the Start names none: the first of its
 * voices in that language, or null for a provider whose voices name no language, which keeps its
 * default voice.
 */
export function cascadeLanguageVoice(
  declaration: VoicesByLanguage,
  language: RuntimeLanguage,
): string | null {
  const voices = Object.entries(declaration.voiceLanguages ?? {});

  return voices.find(([, spoken]) => spoken === language)?.[0] ?? null;
}

/**
 * Decides every provider setting: each group's provider, as the start names it, then each
 * setting the start gave and that provider's default for every other, and for both speech
 * groups the Run's language. A speech output whose voices each speak one language defaults to
 * the Run's language's voice.
 */
export function resolveCascadeProviderSettings(
  given: CascadeExecutionSettings,
  language: RuntimeLanguage,
): CascadeProviderSettingsValue {
  const decide = (
    declarations: readonly Readonly<{ provider: string; defaults: object }>[],
    group: Readonly<{ provider: string }>,
  ) => ({ ...declarationOf(declarations, group.provider).defaults, ...group });

  const output: VoicesByLanguage = declarationOf(speechOutput, given.speechOutput.provider);
  const voice = cascadeLanguageVoice(output, language);

  return decodeProviderSettings({
    languageModel: decide(languageModel, given.languageModel),
    speechInput: { ...decide(speechInput, given.speechInput), language },
    speechOutput: {
      ...decide(
        speechOutput,
        voice === null ? given.speechOutput : { voice, ...given.speechOutput },
      ),
      language,
    },
  });
}

/**
 * The refusal of a Run whose language a chosen speech provider does not accept, naming the
 * language, the provider and its component, as
 * `unsupported_language:<language>:<provider>_<component>`; or whose speech output's chosen
 * voice speaks another language, naming the voice and the Run's language, such as
 * `unsupported_voice:Everly:fr`; null when every one accepts it.
 */
export function unsupportedCascadeLanguage(
  settings: CascadeProviderSettingsValue,
): `unsupported_language:${string}` | `unsupported_voice:${string}` | null {
  const chosen = chosenCascadeProviders(settings);

  const speech = [
    ["speech_input", chosen.speechInput, settings.speechInput.language],
    ["speech_output", chosen.speechOutput, settings.speechOutput.language],
  ] as const;

  for (const [component, declaration, language] of speech) {
    const accepted: readonly RuntimeLanguage[] = declaration.languages;

    if (!accepted.includes(language))
      return `unsupported_language:${language}:${declaration.provider}_${component}`;
  }

  const { voice, language } = settings.speechOutput;
  const voices: VoicesByLanguage = chosen.speechOutput;
  const spoken = voices.voiceLanguages?.[voice];

  return spoken === undefined || spoken === language
    ? null
    : `unsupported_voice:${voice}:${language}`;
}

/** Each component's provider declaration, as a Run's settings choose them. */
export function chosenCascadeProviders(settings: CascadeProviderSettingsValue) {
  return {
    speechInput: declarationOf(speechInput, settings.speechInput.provider),
    languageModel: declarationOf(languageModel, settings.languageModel.provider),
    speechOutput: declarationOf(speechOutput, settings.speechOutput.provider),
  };
}

/**
 * Whether the language model a Run's settings choose accepts this reasoning effort: every effort,
 * unless its provider names those it accepts.
 */
export function cascadeLanguageModelAccepts(
  settings: CascadeProviderSettingsValue,
  effort: ReasoningEffort,
): boolean {
  const chosen: Readonly<{ provider: string; reasoningEfforts?: readonly ReasoningEffort[] }> =
    chosenCascadeProviders(settings).languageModel;

  return chosen.reasoningEfforts?.includes(effort) ?? true;
}

/**
 * The settings of the session's providers, from which its provider assembly builds one adapter
 * per component. The controlled stand-ins read none.
 */
export class CascadeProviderSettings extends Context.Service<
  CascadeProviderSettings,
  CascadeProviderSettingsValue
>()("providers/cascade/CascadeProviderSettings") {}
