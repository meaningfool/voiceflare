import { Schema } from "effect";
import {
  cascadeExecutionSettingsSchema,
  cascadeLanguageVoice,
  cascadeProviderDeclarations,
} from "../../providers/cascade/settings.ts";
import {
  runtimeLanguageValues,
  type RuntimeLanguage,
} from "../../shared/contracts/runtimeStart.ts";

/**
 * The Cascade providers Lab's page offers, read from Cascade's own declarations: each component's
 * registered providers, in their order, and for each the settings it declares a closed list of
 * values for (its model and voice), and the numeric settings the page offers (Gradium speech
 * input's turn rule) with their closed list of values or their limits, each with its default.
 * A voice list whose voices each speak one language, Gradium's, also lists them by language,
 * with each language's default. A provider Cascade registers appears on the page without a
 * change to Lab, and Lab keeps no copy of a provider's values, limits or defaults.
 */
const listedSettings = ["model", "voice"] as const;

type ListedSetting = (typeof listedSettings)[number];

type ListedValues = Readonly<{ values: readonly string[]; default: string }>;

/** For each Run language some voice speaks, those voices and the one a Run in it gets. */
type VoicesByLanguage = Partial<Record<RuntimeLanguage, ListedValues>>;

/**
 * A voice list whose voices each speak one language also lists them by the language they speak.
 */
type VoiceValues = ListedValues & Readonly<{ languages?: VoicesByLanguage }>;

/** The closed lists a provider declares among the settings the page offers. */
type ProviderLists = { model?: ListedValues; voice?: VoiceValues };

const numberSettings = ["turnHorizon", "turnThreshold", "turnSteps"] as const;

type NumberSetting = (typeof numberSettings)[number];

/** A numeric setting's closed list of values, or its inclusive limits, with its default. */
type NumberOption =
  | Readonly<{ values: readonly number[]; default: number }>
  | Readonly<{ minimum: number; maximum: number; integer: boolean; default: number }>;

type ProviderNumbers = Partial<Record<NumberSetting, NumberOption>>;

/** A provider's declared default for a setting; null where it leaves the setting unsent. */
type DeclaredDefault = string | number | null;

type ProviderOption = Readonly<{
  provider: string;
  lists: Readonly<ProviderLists>;
  numbers: Readonly<ProviderNumbers>;
}>;

/** A JSON Schema node as Effect Schema describes a setting, with the keywords Lab reads. */
interface SettingNode {
  readonly type?: string | undefined;
  readonly enum?: readonly Schema.Json[] | undefined;
  readonly anyOf?: readonly SettingNode[] | undefined;
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
  readonly properties?: Readonly<Record<string, SettingNode>> | undefined;
}

const SettingNode: Schema.Codec<SettingNode> = Schema.Struct({
  type: Schema.optional(Schema.String),
  enum: Schema.optional(Schema.Array(Schema.Json)),
  anyOf: Schema.optional(Schema.Array(Schema.suspend(() => SettingNode))),
  minimum: Schema.optional(Schema.Finite),
  maximum: Schema.optional(Schema.Finite),
  properties: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.suspend(() => SettingNode),
    ),
  ),
});

/**
 * What a Start may give, as Effect Schema describes Cascade's settings schema: one group per
 * component, one variant per provider, each naming its provider in a one-value enumeration and
 * each closed list in an enumeration.
 */
const startSettings = Schema.decodeUnknownSync(SettingNode)(
  Schema.toJsonSchemaDocument(cascadeExecutionSettingsSchema).schema,
);

/** The values a setting's closed list holds, its alternatives' included; none when it has none. */
function enumOf(node: SettingNode | undefined): readonly Schema.Json[] | undefined {
  if (node === undefined) return undefined;

  if (node.enum !== undefined) return node.enum;

  const values = node.anyOf?.flatMap((alternative) => enumOf(alternative) ?? []);

  return values === undefined || values.length === 0 ? undefined : values;
}

/**
 * A numeric setting as Effect Schema describes it: an enumeration of numbers, or a number with
 * both limits, as the page's decoder accepts them. The provider's default must be one the
 * setting accepts.
 */
function numberOption(
  declared: SettingNode | undefined,
  fallback: DeclaredDefault | undefined,
): NumberOption | undefined {
  if (declared === undefined || typeof fallback !== "number") return undefined;
  const values = enumOf(declared);

  if (values !== undefined) {
    const numbers = values.filter((value) => typeof value === "number");

    return numbers.length === values.length && numbers.includes(fallback)
      ? { values: numbers, default: fallback }
      : undefined;
  }

  const { minimum, maximum } = declared;
  const integer = declared.type === "integer";

  if (
    (declared.type !== "number" && !integer) ||
    minimum === undefined ||
    maximum === undefined ||
    minimum >= maximum ||
    fallback < minimum ||
    fallback > maximum ||
    (integer && !Number.isInteger(fallback))
  )
    return undefined;

  return { minimum, maximum, integer, default: fallback };
}

/**
 * A speech output's voices by the language each speaks: for each Run language one of them
 * speaks, those voices and the one Cascade gives a Run in it that names none.
 */
function voicesByLanguage(
  values: readonly string[],
  declaration: Readonly<{
    provider: string;
    voiceLanguages?: Readonly<Record<string, RuntimeLanguage>>;
  }>,
): VoicesByLanguage {
  const languages: VoicesByLanguage = {};

  for (const language of runtimeLanguageValues) {
    const spoken = values.filter((value) => declaration.voiceLanguages?.[value] === language);
    const fallback = cascadeLanguageVoice(declaration, language);

    if (fallback !== null && spoken.includes(fallback))
      languages[language] = { values: spoken, default: fallback };
  }

  return languages;
}

function providerOption(
  component: keyof typeof cascadeProviderDeclarations,
  declaration: Readonly<{
    provider: string;
    defaults: Readonly<Partial<Record<ListedSetting | NumberSetting, DeclaredDefault>>>;
    voiceLanguages?: Readonly<Record<string, RuntimeLanguage>>;
  }>,
): ProviderOption {
  const variant = startSettings.properties?.[component]?.anyOf?.find((candidate) => {
    const [provider, ...others] = enumOf(candidate.properties?.["provider"]) ?? [];

    return others.length === 0 && provider === declaration.provider;
  });

  if (variant === undefined)
    throw new Error(`cascade_provider_settings_missing:${component}:${declaration.provider}`);
  const lists: ProviderLists = {};

  for (const setting of listedSettings) {
    const values = enumOf(variant.properties?.[setting])?.filter(
      (value) => typeof value === "string",
    );

    const fallback = declaration.defaults[setting];

    if (values !== undefined && typeof fallback === "string" && values.includes(fallback))
      lists[setting] = { values, default: fallback };
  }

  const { voice } = lists;

  if (voice !== undefined && declaration.voiceLanguages !== undefined)
    lists.voice = { ...voice, languages: voicesByLanguage(voice.values, declaration) };

  const numbers: ProviderNumbers = {};

  for (const setting of numberSettings) {
    const option = numberOption(variant.properties?.[setting], declaration.defaults[setting]);

    if (option !== undefined) numbers[setting] = option;
  }

  return { provider: declaration.provider, lists, numbers };
}

export const labCascadeProviderOptions = {
  speechInput: cascadeProviderDeclarations.speechInput.map((declaration) =>
    providerOption("speechInput", declaration),
  ),
  languageModel: cascadeProviderDeclarations.languageModel.map((declaration) =>
    providerOption("languageModel", declaration),
  ),
  speechOutput: cascadeProviderDeclarations.speechOutput.map((declaration) =>
    providerOption("speechOutput", declaration),
  ),
};
