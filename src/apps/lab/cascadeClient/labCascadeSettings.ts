import {
  labCascadeComponents,
  labCascadeListedSettings,
  labCascadeNumberSettings,
  type LabCascadeComponent,
  type LabCascadeListedSetting,
  type LabCascadeNumberSetting,
  type LabCascadeNumberSettingOption,
  type LabCascadeProviderOption,
  type LabCascadeProviderOptions,
} from "../data/cascadeProviderOptions";

/** The provider settings the Cascade panel offers, with the type of each one's value. */
type LabCascadeProviderSettings = Partial<
  Record<LabCascadeListedSetting, string> & Record<LabCascadeNumberSetting, number>
>;

/** One component's choice: its provider and that provider's offered settings. */
export type LabCascadeComponentChoice = Readonly<{
  provider: string;
  settings: Readonly<LabCascadeProviderSettings>;
}>;

/** The Cascade panel's values: one choice per component. */
export type LabCascadeChoices = Readonly<{
  speechInput: LabCascadeComponentChoice;
  languageModel: LabCascadeComponentChoice;
  speechOutput: LabCascadeComponentChoice;
}>;

/**
 * One edit of a Cascade panel control, which `applyLabCascadeChange` applies. The value is the
 * control's, as text; a numeric setting reads it as a number.
 */
export type LabCascadeChange = Readonly<{
  component: LabCascadeComponent;
  setting: "provider" | LabCascadeListedSetting | LabCascadeNumberSetting;
  value: string;
}>;

/** The settings a Lab Cascade Start sends: every group, each naming its provider. */
export type LabCascadeExecutionSettings = Readonly<
  Record<LabCascadeComponent, Readonly<Record<string, string | number>>>
>;

/** The most values a numeric control offers for a range; the panel picks evenly between limits. */
const rangeChoices = 20;

/**
 * The values a numeric setting's control offers: its closed list, or for a range, evenly spaced
 * values from the minimum to the maximum (each whole number of a short integer range), always
 * including the default.
 */
export function labCascadeNumberChoices(option: LabCascadeNumberSettingOption): readonly number[] {
  if ("values" in option) return option.values;
  const { minimum, maximum, integer } = option;
  const count = integer ? Math.min(maximum - minimum, rangeChoices) : rangeChoices;
  const values = new Set([option.default]);

  for (let index = 0; index <= count; index += 1) {
    const value = minimum + ((maximum - minimum) * index) / count;
    values.add(integer ? Math.round(value) : Math.round(value * 1e6) / 1e6);
  }

  return [...values].sort((left, right) => left - right);
}

/** Whether a number is a value the provider accepts for this setting. */
function acceptsNumber(option: LabCascadeNumberSettingOption, value: number): boolean {
  if ("values" in option) return option.values.includes(value);

  return (
    value >= option.minimum &&
    value <= option.maximum &&
    (!option.integer || Number.isInteger(value))
  );
}

function defaultChoice(option: LabCascadeProviderOption): LabCascadeComponentChoice {
  const settings: LabCascadeProviderSettings = {};

  for (const setting of labCascadeListedSettings) {
    const list = option.lists[setting];

    if (list !== undefined) settings[setting] = list.default;
  }

  for (const setting of labCascadeNumberSettings) {
    const number = option.numbers[setting];

    if (number !== undefined) settings[setting] = number.default;
  }

  return { provider: option.provider, settings };
}

/** Each component's first offered provider with its defaults: the panel's preselected choices. */
export function createLabCascadeChoices(options: LabCascadeProviderOptions): LabCascadeChoices {
  const first = (component: LabCascadeComponent) => {
    const [option] = options[component];

    if (option === undefined) throw new Error(`cascade_provider_missing:${component}`);

    return defaultChoice(option);
  };

  return {
    speechInput: first("speechInput"),
    languageModel: first("languageModel"),
    speechOutput: first("speechOutput"),
  };
}

/**
 * A provider as the panel offers it for a Run in this language: a voice list that lists its
 * voices by language offers only the language's, from its default for that language, and a
 * provider none of whose voices speak the language is not offered. Null when it is not.
 */
function inLanguage(
  option: LabCascadeProviderOption,
  language: string,
): LabCascadeProviderOption | null {
  const languages = option.lists.voice?.languages;

  if (languages === undefined) return option;
  const voice = languages[language];

  return voice === undefined ? null : { ...option, lists: { ...option.lists, voice } };
}

/**
 * The providers the panel offers for a Run in this language: for each component, those Runtime
 * can run it on, in the order Lab's Worker lists them, each with the voices that speak the
 * language. `runnable` names them by provider, or is undefined for a component Runtime places no
 * requirement on, whose providers are all offered. Null when a component has none: Runtime
 * cannot run Cascade.
 */
export function offeredLabCascadeOptions(
  options: LabCascadeProviderOptions,
  runnable: (component: LabCascadeComponent) => readonly string[] | undefined,
  language: string,
): LabCascadeProviderOptions | null {
  const offer = (component: LabCascadeComponent) => {
    const providers = runnable(component);

    return options[component].flatMap((option) => {
      const offered = inLanguage(option, language);

      return offered === null || (providers !== undefined && !providers.includes(option.provider))
        ? []
        : [offered];
    });
  };

  const offered = {
    speechInput: offer("speechInput"),
    languageModel: offer("languageModel"),
    speechOutput: offer("speechOutput"),
  };

  return labCascadeComponents.every((component) => offered[component].length > 0) ? offered : null;
}

/** Whether every component's chosen provider is one the panel offers. */
export function areLabCascadeChoicesOffered(
  options: LabCascadeProviderOptions,
  choices: LabCascadeChoices,
): boolean {
  return labCascadeComponents.every((component) =>
    options[component].some(({ provider }) => provider === choices[component].provider),
  );
}

/**
 * The choices among the values the panel offers: a listed setting whose chosen value is not
 * offered, such as an English voice once the Run is in French, takes its list's default. Each
 * component keeps its provider, which must be offered.
 */
export function labCascadeChoicesAmong(
  options: LabCascadeProviderOptions,
  choices: LabCascadeChoices,
): LabCascadeChoices {
  const fit = (component: LabCascadeComponent): LabCascadeComponentChoice => {
    const choice = choices[component];
    const chosen = options[component].find(({ provider }) => provider === choice.provider);
    const settings: LabCascadeProviderSettings = { ...choice.settings };

    for (const setting of labCascadeListedSettings) {
      const list = chosen?.lists[setting];
      const value = settings[setting];

      if (list !== undefined && value !== undefined && !list.values.includes(value))
        settings[setting] = list.default;
    }

    return { provider: choice.provider, settings };
  };

  return {
    speechInput: fit("speechInput"),
    languageModel: fit("languageModel"),
    speechOutput: fit("speechOutput"),
  };
}

function isNumberSetting(setting: LabCascadeChange["setting"]): setting is LabCascadeNumberSetting {
  return labCascadeNumberSettings.some((candidate) => candidate === setting);
}

/**
 * The panel's values after one edit. A newly chosen provider starts from its own defaults; a
 * value outside a control's options or limits changes nothing.
 */
export function applyLabCascadeChange(
  options: LabCascadeProviderOptions,
  current: LabCascadeChoices,
  { component, setting, value }: LabCascadeChange,
): LabCascadeChoices {
  const providers = options[component];

  if (setting === "provider") {
    const option = providers.find((candidate) => candidate.provider === value);

    return option === undefined ? current : { ...current, [component]: defaultChoice(option) };
  }

  const choice = current[component];
  const chosen = providers.find((candidate) => candidate.provider === choice.provider);

  const withSetting = (next: string | number): LabCascadeChoices => ({
    ...current,
    [component]: { ...choice, settings: { ...choice.settings, [setting]: next } },
  });

  if (isNumberSetting(setting)) {
    const number = chosen?.numbers[setting];
    const parsed = value.trim() === "" ? Number.NaN : Number(value);

    return number === undefined || !acceptsNumber(number, parsed) ? current : withSetting(parsed);
  }

  const list = chosen?.lists[setting];

  return list === undefined || !list.values.includes(value) ? current : withSetting(value);
}

/**
 * The execution settings of a Start with these choices: every group, naming its provider and its
 * offered settings, since Runtime chooses no provider for a Start.
 */
export function labCascadeExecutionSettings(
  choices: LabCascadeChoices,
): LabCascadeExecutionSettings {
  const group = ({ provider, settings }: LabCascadeComponentChoice) => ({ provider, ...settings });

  return {
    speechInput: group(choices.speechInput),
    languageModel: group(choices.languageModel),
    speechOutput: group(choices.speechOutput),
  };
}
