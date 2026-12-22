import type { ReactNode } from "react";
import { Option, Schema } from "effect";

import { Field, FieldLabel } from "@/apps/lab/components/ui/field";
import type { ProviderLanguages } from "../../../worker/shared/contracts/languages.ts";
import type { LabChosenProviders } from "./data/conversationCatalog";
import type { LabProviderSettings, LabSettingBounds } from "./data/providerSettings";
import { LabSelectField } from "./LabSelectField";
import type { LabRealtimeSettings } from "./realtimeClient/labRealtimeSettings";

/**
 * What an execution shows on the Lab page beside the selected Conversation's editor: its heading,
 * its settings, and the page features today's page of that execution has.
 *
 * Each execution's settings panel is thin: it names its settings, their labels and steps, and
 * reads every choice, every bound and the values it starts from in its provider's entry of
 * Runtime's catalog (`data/providerSettings.ts`), which Runtime checks a Start against.
 */
export type LabExecutionPanel = Readonly<{
  heading: string;
  /** The page's accessible name. */
  label: string;
  /** The prefix of the page's section ids. */
  idPrefix: string;
  /** The execution's settings, shown in Settings after the interview duration. */
  settings: ReactNode;
  /** Lab's saved prompts: choose, reload and save; the instructions stay editable while live. */
  savedPrompts: boolean;
  /** Where the live Conversation state appears; in Settings, the countdown appears with it. */
  liveFacts: "settings" | "interview";
}>;

/**
 * The page's panel with the execution's settings. Every execution shares the page's ids, so the
 * same controls keep the same names whichever execution is selected.
 */
function executionPanel(settings: ReactNode): LabExecutionPanel {
  return {
    heading: "Interview",
    label: "Live Interview",
    idPrefix: "live",
    settings,
    savedPrompts: true,
    liveFacts: "settings",
  };
}

/** The panel while no execution's settings can be shown: none selected, or none Lab reads. */
export function unavailableExecutionPanel(message: string | null): LabExecutionPanel {
  return executionPanel(message === null ? null : <p role="alert">{message}</p>);
}

/** The Realtime panel, holding Realtime's settings, its reasoning effort among them. */
export function realtimeExecutionPanel(props: RealtimeSettingsProps): LabExecutionPanel {
  return executionPanel(<RealtimeSettings {...props} />);
}

/**
 * The Gemini Live panel, holding Gemini Live's settings: its model, the voice and how Gemini's
 * voice activity detection ends the participant's turn. Its thinking is pinned, and the shared
 * language and interruption controls stay the page's.
 */
export function geminiLiveExecutionPanel(props: GeminiLiveSettingsProps): LabExecutionPanel {
  return executionPanel(<GeminiLiveSettings {...props} />);
}

/**
 * The Cascade panel, holding the settings of Cascade's parts, each on the provider chosen for it:
 * the speech-to-text's model and turn detection, Soniox's or Gradium's, the model's reasoning
 * effort, Cerebras's or OpenAI's, and the voice, Soniox's or Gradium's, among those that speak the
 * Run's language; and, for a combination whose parts declare one, such as ordered steps', the
 * decision model, on any provider its entry declares, with a threshold for one whose answers are
 * probabilities. The shared language and interruption controls stay the page's.
 */
export function cascadeExecutionPanel(props: CascadeSettingsProps): LabExecutionPanel {
  return executionPanel(<CascadeSettings {...props} />);
}

/** The option of a select for each value, labelled by the panel's own labels where it has one. */
function selectOptions(
  values: readonly string[],
  labels: Readonly<Record<string, string>> = {},
): readonly Readonly<{ label: string; value: string }>[] {
  return values.map((value) => ({ label: labels[value] ?? value, value }));
}

function choose(options: readonly string[], value: string): string | undefined {
  return options.find((candidate) => candidate === value);
}

/** Whether a whole number typed as text lies within the bounds. */
function isWholeNumberWithin(value: string, bounds: LabSettingBounds): boolean {
  const parsed = Number(value);

  return (
    value.trim().length > 0 &&
    Number.isInteger(parsed) &&
    parsed >= bounds.minimum &&
    parsed <= bounds.maximum
  );
}

// ---------------------------------------------------------------------------------------------
// Gemini Live

/** Gemini Live's settings, as the Start carries them (`worker/providers/geminiLive/settings.ts`). */
const LabGeminiLiveSettings = Schema.Struct({
  model: Schema.String,
  voice: Schema.String,
  endOfSpeechSensitivity: Schema.String,
  silenceDurationMs: Schema.Int,
});

type LabGeminiLiveSettings = typeof LabGeminiLiveSettings.Type;

/** Gemini Live's recommended settings, every one the panel shows, and no other. */
const decodeGeminiLiveRecommended = Schema.decodeUnknownOption(LabGeminiLiveSettings, {
  onExcessProperty: "error",
});

/** What Gemini Live's catalog entry offers each of its settings. */
type GeminiLiveOptions = Readonly<{
  models: readonly string[];
  voices: readonly string[];
  endOfSpeechSensitivities: readonly string[];
  silenceDurationMs: LabSettingBounds;
}>;

/** The Gemini Live panel's values. */
export type GeminiLiveRunSettings = Readonly<{
  options: GeminiLiveOptions;
  settings: LabGeminiLiveSettings;
  /** The silence duration as typed, which may not yet be a valid duration. */
  silenceDurationInput: string;
}>;

/**
 * The Gemini Live panel's values from its provider's catalog entry, starting from the settings it
 * recommends; null when the entry does not describe the settings the panel shows.
 */
export function createGeminiLiveRunSettings(
  provider: LabProviderSettings,
): GeminiLiveRunSettings | null {
  const silenceDurationMs = provider.bounds("silenceDurationMs");

  return Option.match(decodeGeminiLiveRecommended(provider.recommended), {
    onNone: () => null,
    onSome: (settings) =>
      silenceDurationMs === null
        ? null
        : {
            options: {
              models: provider.choices("model"),
              voices: provider.choices("voice"),
              endOfSpeechSensitivities: provider.choices("endOfSpeechSensitivity"),
              silenceDurationMs,
            },
            settings,
            silenceDurationInput: String(settings.silenceDurationMs),
          },
  });
}

/** One edit of a Gemini Live panel control, which `applyGeminiLiveSettingsChange` applies. */
export type GeminiLiveSettingsChange = Readonly<{
  setting: "model" | "voice" | "endOfSpeechSensitivity" | "silenceDurationMs";
  value: string;
}>;

/** The panel's labels for Gemini's end-of-speech sensitivities. */
const endOfSpeechSensitivityLabels: Readonly<Record<string, string>> = {
  END_SENSITIVITY_LOW: "Low",
  END_SENSITIVITY_HIGH: "High",
};

/** The silence duration's step, in ms: the panel's own. */
const silenceDurationStepMs = 100;

/** The panel's values after one edit; a value outside a control's options changes nothing. */
export function applyGeminiLiveSettingsChange(
  current: GeminiLiveRunSettings,
  change: GeminiLiveSettingsChange,
): GeminiLiveRunSettings {
  const { options } = current;
  const withSetting = (next: Partial<LabGeminiLiveSettings>): GeminiLiveRunSettings => ({
    ...current,
    settings: { ...current.settings, ...next },
  });

  const chosen = (values: readonly string[], set: (value: string) => GeminiLiveRunSettings) => {
    const value = choose(values, change.value);

    return value === undefined ? current : set(value);
  };

  switch (change.setting) {
    case "model":
      return chosen(options.models, (model) => withSetting({ model }));
    case "voice":
      return chosen(options.voices, (voice) => withSetting({ voice }));
    case "endOfSpeechSensitivity":
      return chosen(options.endOfSpeechSensitivities, (endOfSpeechSensitivity) =>
        withSetting({ endOfSpeechSensitivity }),
      );
    case "silenceDurationMs":
      return isWholeNumberWithin(change.value, options.silenceDurationMs)
        ? {
            ...withSetting({ silenceDurationMs: Number(change.value) }),
            silenceDurationInput: change.value,
          }
        : { ...current, silenceDurationInput: change.value };
  }
}

/** Whether the Gemini Live panel lets a run start: its silence duration must be valid as typed. */
export function geminiLiveSettingsReady({
  options,
  silenceDurationInput,
}: GeminiLiveRunSettings): boolean {
  return isWholeNumberWithin(silenceDurationInput, options.silenceDurationMs);
}

export type GeminiLiveSettingsProps = Readonly<{
  values: GeminiLiveRunSettings;
  /** Locks the settings while a run starts, is live or ends: its session keeps those it opened with. */
  disabled: boolean;
  onChange: (change: GeminiLiveSettingsChange) => void;
}>;

function GeminiLiveSettings({ values, disabled, onChange }: GeminiLiveSettingsProps) {
  const { options, settings, silenceDurationInput } = values;
  const silence = options.silenceDurationMs;
  const silenceValid = isWholeNumberWithin(silenceDurationInput, silence);

  return (
    <>
      <LabSelectField
        disabled={disabled}
        label="Model"
        name="geminiModel"
        onValueChange={(value) => onChange({ setting: "model", value })}
        options={selectOptions(options.models)}
        value={settings.model}
      />
      <p className="run-setting-note">
        Minimal thinking; a conversation and its closing last under 10 minutes together.
      </p>
      <LabSelectField
        disabled={disabled}
        label="Voice"
        name="geminiVoice"
        onValueChange={(value) => onChange({ setting: "voice", value })}
        options={selectOptions(options.voices)}
        value={settings.voice}
      />
      <LabSelectField
        disabled={disabled}
        label="End-of-speech sensitivity"
        name="endOfSpeechSensitivity"
        onValueChange={(value) => onChange({ setting: "endOfSpeechSensitivity", value })}
        options={selectOptions(options.endOfSpeechSensitivities, endOfSpeechSensitivityLabels)}
        value={settings.endOfSpeechSensitivity}
      />
      <Field className="run-setting-field">
        <FieldLabel htmlFor="gemini-silence-duration">Silence duration (ms)</FieldLabel>
        <input
          id="gemini-silence-duration"
          aria-invalid={!silenceValid}
          className="live-number-input"
          type="number"
          disabled={disabled}
          min={silence.minimum}
          max={silence.maximum}
          step={silenceDurationStepMs}
          value={silenceDurationInput}
          onChange={(event) =>
            onChange({ setting: "silenceDurationMs", value: event.currentTarget.value })
          }
        />
        {silenceValid ? null : (
          <p role="alert">
            Enter a whole number from {silence.minimum} to {silence.maximum}.
          </p>
        )}
      </Field>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Cascade

/** Soniox speech-to-text's settings, as the Start carries them (`worker/providers/cascade/`). */
const LabSonioxSpeechInput = Schema.Struct({
  provider: Schema.Literal("soniox"),
  model: Schema.String,
  endpointSensitivity: Schema.Finite,
  maxEndpointDelayMs: Schema.Int,
  endpointLatencyAdjustmentLevel: Schema.Int,
});

/** Gradium speech-to-text's settings, as the Start carries them. */
const LabGradiumSpeechInput = Schema.Struct({
  provider: Schema.Literal("gradium"),
  model: Schema.String,
  delayInFrames: Schema.Finite,
  turnHorizon: Schema.Finite,
  turnThreshold: Schema.Finite,
  turnSteps: Schema.Int,
});

/** A language model's settings, Cerebras's or OpenAI's, as the Start carries them. */
const LabCascadeLanguageModel = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  reasoningEffort: Schema.String,
});

/**
 * A decision model's settings, as the Start carries them: Cerebras's and OpenAI's name the one
 * reasoning effort they take, and a provider whose answers are probabilities, such as TypeSafe
 * Jev, the threshold that makes one true.
 */
const LabCascadeDecisionModel = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  reasoningEffort: Schema.optionalKey(Schema.String),
  threshold: Schema.optionalKey(Schema.Finite),
});

/** A text-to-speech's settings, Soniox's or Gradium's, as the Start carries them. */
const LabCascadeSpeechOutput = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  voice: Schema.String,
});

/** Each provider's recommended settings, every one the panel shows, and no other. */
const decodeSonioxSpeechInput = Schema.decodeUnknownOption(LabSonioxSpeechInput, {
  onExcessProperty: "error",
});

const decodeGradiumSpeechInput = Schema.decodeUnknownOption(LabGradiumSpeechInput, {
  onExcessProperty: "error",
});

const decodeLanguageModelRecommended = Schema.decodeUnknownOption(LabCascadeLanguageModel, {
  onExcessProperty: "error",
});

const decodeSpeechOutputRecommended = Schema.decodeUnknownOption(LabCascadeSpeechOutput, {
  onExcessProperty: "error",
});

const decodeDecisionModelRecommended = Schema.decodeUnknownOption(LabCascadeDecisionModel, {
  onExcessProperty: "error",
});

/** Soniox's speech-to-text panel: its model and its turn detection. */
type SonioxSpeechInputValues = Readonly<{
  provider: "soniox";
  options: Readonly<{
    models: readonly string[];
    endpointSensitivity: LabSettingBounds;
    maxEndpointDelayMs: LabSettingBounds;
    endpointLatencyAdjustmentLevel: LabSettingBounds;
  }>;
  settings: typeof LabSonioxSpeechInput.Type;
  /** The endpoint sensitivity as typed, which may not yet be a valid sensitivity. */
  endpointSensitivityInput: string;
  /** The longest endpoint delay as typed, which may not yet be a valid delay. */
  maxEndpointDelayInput: string;
}>;

/** Gradium's speech-to-text panel: its model, its delay and Cascade's turn rule over it. */
type GradiumSpeechInputValues = Readonly<{
  provider: "gradium";
  options: Readonly<{
    models: readonly string[];
    delaysInFrames: readonly number[];
    turnHorizons: readonly number[];
    turnThreshold: LabSettingBounds;
    turnSteps: LabSettingBounds;
  }>;
  settings: typeof LabGradiumSpeechInput.Type;
  /** The turn threshold as typed, which may not yet be a valid threshold. */
  turnThresholdInput: string;
}>;

type SpeechInputValues = SonioxSpeechInputValues | GradiumSpeechInputValues;

/** A language model's panel: its model and its reasoning efforts. */
type LanguageModelValues = Readonly<{
  provider: string;
  options: Readonly<{ models: readonly string[]; reasoningEfforts: readonly string[] }>;
  settings: typeof LabCascadeLanguageModel.Type;
}>;

/**
 * A decision model's panel: the settings it recommends, and, for one that takes a threshold, the
 * threshold's bounds and the threshold as typed, which may not yet be a valid one.
 */
type DecisionModelValues = Readonly<{
  provider: string;
  settings: typeof LabCascadeDecisionModel.Type;
  threshold: Readonly<{ bounds: LabSettingBounds; input: string }> | null;
}>;

/** A text-to-speech's panel: its model and its voices, by language when its voices depend on it. */
type SpeechOutputValues = Readonly<{
  provider: string;
  options: Readonly<{
    models: readonly string[];
    voices: readonly string[];
    /** The voice the provider recommends, which the voice picker offers first. */
    recommendedVoice: string;
    /** The voices the provider offers in each language, when its voices depend on it. */
    voicesByLanguage: Readonly<Record<string, readonly string[]>> | null;
  }>;
  settings: typeof LabCascadeSpeechOutput.Type;
}>;

/** One of Cascade's parts: the provider chosen, and each provider's panel, in the catalog's order. */
type CascadePartValues<Values extends Readonly<{ provider: string }>> = Readonly<{
  chosen: string;
  providers: readonly Values[];
}>;

/**
 * The Cascade panel's values: each part's providers' panels and the provider chosen for it, the
 * decision model's only for a combination whose parts declare one.
 */
export type CascadeRunSettings = Readonly<{
  speechInput: CascadePartValues<SpeechInputValues>;
  languageModel: CascadePartValues<LanguageModelValues>;
  decisionModel?: CascadePartValues<DecisionModelValues>;
  speechOutput: CascadePartValues<SpeechOutputValues>;
}>;

/** One provider of a part in Runtime's catalog, as Lab's panels read it. */
type CascadeProviderEntry = Readonly<{
  provider: string;
  /** Whether Runtime holds its key. */
  held: boolean;
  settings: LabProviderSettings;
  languages?: ProviderLanguages;
}>;

/**
 * A Cascade entry's parts' providers in Runtime's catalog, in its order: the decision model's
 * only when the entry declares that part.
 */
export type CascadePartSettings = Readonly<{
  speechInput: readonly CascadeProviderEntry[];
  languageModel: readonly CascadeProviderEntry[];
  decisionModel?: readonly CascadeProviderEntry[];
  speechOutput: readonly CascadeProviderEntry[];
}>;

/** A speech-to-text's panel from its catalog entry, for a provider the panel knows; else null. */
function speechInputValues({ provider, settings }: CascadeProviderEntry): SpeechInputValues | null {
  if (provider === "soniox") {
    const endpointSensitivity = settings.bounds("endpointSensitivity");
    const maxEndpointDelayMs = settings.bounds("maxEndpointDelayMs");
    const endpointLatencyAdjustmentLevel = settings.bounds("endpointLatencyAdjustmentLevel");
    const recommended = Option.getOrNull(decodeSonioxSpeechInput(settings.recommended));

    return recommended === null ||
      endpointSensitivity === null ||
      maxEndpointDelayMs === null ||
      endpointLatencyAdjustmentLevel === null
      ? null
      : {
          provider,
          options: {
            models: settings.choices("model"),
            endpointSensitivity,
            maxEndpointDelayMs,
            endpointLatencyAdjustmentLevel,
          },
          settings: recommended,
          endpointSensitivityInput: String(recommended.endpointSensitivity),
          maxEndpointDelayInput: String(recommended.maxEndpointDelayMs),
        };
  }

  if (provider === "gradium") {
    const turnThreshold = settings.bounds("turnThreshold");
    const turnSteps = settings.bounds("turnSteps");
    const recommended = Option.getOrNull(decodeGradiumSpeechInput(settings.recommended));

    return recommended === null || turnThreshold === null || turnSteps === null
      ? null
      : {
          provider,
          options: {
            models: settings.choices("model"),
            delaysInFrames: settings.numberChoices("delayInFrames"),
            turnHorizons: settings.numberChoices("turnHorizon"),
            turnThreshold,
            turnSteps,
          },
          settings: recommended,
          turnThresholdInput: String(recommended.turnThreshold),
        };
  }

  return null;
}

function languageModelValues({
  provider,
  settings,
}: CascadeProviderEntry): LanguageModelValues | null {
  return Option.match(decodeLanguageModelRecommended(settings.recommended), {
    onNone: () => null,
    onSome: (recommended) => ({
      provider,
      options: {
        models: settings.choices("model"),
        reasoningEfforts: settings.choices("reasoningEffort"),
      },
      settings: recommended,
    }),
  });
}

/**
 * A decision model's panel from its catalog entry, at the settings it recommends; null when Lab
 * cannot read them, or when they name a threshold whose bounds its settings do not give.
 */
function decisionModelValues({
  provider,
  settings,
}: CascadeProviderEntry): DecisionModelValues | null {
  return Option.match(decodeDecisionModelRecommended(settings.recommended), {
    onNone: () => null,
    onSome: (recommended) => {
      if (recommended.threshold === undefined)
        return { provider, settings: recommended, threshold: null };
      const bounds = settings.bounds("threshold");

      return bounds === null
        ? null
        : {
            provider,
            settings: recommended,
            threshold: { bounds, input: String(recommended.threshold) },
          };
    },
  });
}

function speechOutputValues({
  provider,
  settings,
  languages,
}: CascadeProviderEntry): SpeechOutputValues | null {
  return Option.match(decodeSpeechOutputRecommended(settings.recommended), {
    onNone: () => null,
    onSome: (recommended) => ({
      provider,
      options: {
        models: settings.choices("model"),
        voices: settings.choices("voice"),
        recommendedVoice: recommended.voice,
        voicesByLanguage: languages?.voicesByLanguage ?? null,
      },
      settings: recommended,
    }),
  });
}

/**
 * A part's panels, each provider the panel can read at the settings it recommends, the first
 * whose key Runtime holds chosen, else the first; null when it can read none.
 */
function partValues<Values extends Readonly<{ provider: string }>>(
  entries: readonly CascadeProviderEntry[],
  read: (entry: CascadeProviderEntry) => Values | null,
): CascadePartValues<Values> | null {
  const readable = entries.flatMap((entry) => {
    const values = read(entry);

    return values === null ? [] : [{ values, held: entry.held }];
  });
  const first = readable.find(({ held }) => held) ?? readable[0];

  return first === undefined
    ? null
    : { chosen: first.values.provider, providers: readable.map(({ values }) => values) };
}

/**
 * The Cascade panel's values from its parts' catalog entries, each part on its first provider
 * whose key Runtime holds, or its first, and each provider at the settings it recommends; null
 * when Lab can read no provider of a part.
 */
export function createCascadeRunSettings(parts: CascadePartSettings): CascadeRunSettings | null {
  const speechInput = partValues(parts.speechInput, speechInputValues);
  const languageModel = partValues(parts.languageModel, languageModelValues);
  const speechOutput = partValues(parts.speechOutput, speechOutputValues);

  if (speechInput === null || languageModel === null || speechOutput === null) return null;
  const values = { speechInput, languageModel, speechOutput };

  if (parts.decisionModel === undefined) return values;
  const decisionModel = partValues(parts.decisionModel, decisionModelValues);

  return decisionModel === null ? null : { ...values, decisionModel };
}

/** The chosen provider's panel of a part. */
function chosenOf<Values extends Readonly<{ provider: string }>>(
  part: CascadePartValues<Values>,
): Values {
  const chosen = part.providers.find(({ provider }) => provider === part.chosen);

  if (chosen === undefined) throw new Error(`no panel for ${part.chosen}`);

  return chosen;
}

/** The part with its chosen provider's panel changed. */
function withChosen<Values extends Readonly<{ provider: string }>>(
  part: CascadePartValues<Values>,
  change: (values: Values) => Values,
): CascadePartValues<Values> {
  return {
    ...part,
    providers: part.providers.map((values) =>
      values.provider === part.chosen ? change(values) : values,
    ),
  };
}

/** The provider chosen for each of Cascade's parts, by part. */
export function cascadeChosenProviders(values: CascadeRunSettings): LabChosenProviders {
  return {
    speechInput: values.speechInput.chosen,
    languageModel: values.languageModel.chosen,
    ...(values.decisionModel === undefined ? {} : { decisionModel: values.decisionModel.chosen }),
    speechOutput: values.speechOutput.chosen,
  };
}

/**
 * The Start's settings: one group per part, its chosen provider's, the decision model's only for
 * a combination whose parts declare one.
 */
export function cascadeExecutionSettings(values: CascadeRunSettings) {
  return {
    speechInput: { ...chosenOf(values.speechInput).settings },
    languageModel: { ...chosenOf(values.languageModel).settings },
    ...(values.decisionModel === undefined
      ? {}
      : { decisionModel: { ...chosenOf(values.decisionModel).settings } }),
    speechOutput: { ...chosenOf(values.speechOutput).settings },
  };
}

/** The voices a text-to-speech offers in the language: those it lists for it, or all. */
function voicesIn(values: SpeechOutputValues, language: string): readonly string[] {
  const byLanguage = values.options.voicesByLanguage;
  const tag =
    byLanguage === null
      ? undefined
      : Object.keys(byLanguage).find(
          (candidate) => candidate.toLowerCase() === language.toLowerCase(),
        );

  return tag === undefined ? values.options.voices : (byLanguage?.[tag] ?? []);
}

/**
 * The panel's values for the language: each text-to-speech whose voice does not speak it switches
 * to one that does, its recommended voice when it does, else its first.
 */
export function applyCascadeLanguage(
  current: CascadeRunSettings,
  language: string,
): CascadeRunSettings {
  return {
    ...current,
    speechOutput: {
      ...current.speechOutput,
      providers: current.speechOutput.providers.map((values) => {
        const voices = voicesIn(values, language);

        if (voices.includes(values.settings.voice)) return values;
        const voice = voices.includes(values.options.recommendedVoice)
          ? values.options.recommendedVoice
          : voices[0];

        return voice === undefined
          ? values
          : { ...values, settings: { ...values.settings, voice } };
      }),
    },
  };
}

/** A setting of Soniox's turn detection. */
type SonioxTurnSetting =
  | "endpointSensitivity"
  | "maxEndpointDelayMs"
  | "endpointLatencyAdjustmentLevel";

/** A setting of Gradium's delay or Cascade's turn rule on Gradium. */
type GradiumTurnSetting = "delayInFrames" | "turnHorizon" | "turnThreshold" | "turnSteps";

/** A setting of the chosen speech-to-text. */
type SpeechInputSetting = "speechInputModel" | SonioxTurnSetting | GradiumTurnSetting;

/** One edit of a Cascade panel control, which `applyCascadeSettingsChange` applies. */
export type CascadeSettingsChange = Readonly<{
  setting:
    | "speechInputProvider"
    | "languageModelProvider"
    | "decisionModelProvider"
    | "speechOutputProvider"
    | SpeechInputSetting
    | "reasoningEffort"
    | "decisionThreshold"
    | "voice";
  value: string;
}>;

/** The panel's steps for its typed numbers: its own. */
const endpointSensitivityStep = 0.1;
const maxEndpointDelayStepMs = 100;
const turnThresholdStep = 0.05;
const decisionThresholdStep = 0.05;

/** Whether a number typed as text lies within the bounds. */
function isNumberWithin(value: string, bounds: LabSettingBounds): boolean {
  const parsed = Number(value);

  return (
    value.trim().length > 0 &&
    Number.isFinite(parsed) &&
    parsed >= bounds.minimum &&
    parsed <= bounds.maximum
  );
}

/** The whole numbers within the bounds, as a select offers them. */
function wholeNumbersWithin(bounds: LabSettingBounds): readonly string[] {
  const first = Math.ceil(bounds.minimum);

  return Array.from({ length: Math.floor(bounds.maximum) - first + 1 }, (_, index) =>
    String(first + index),
  );
}

/** The part with another of its providers chosen; a provider it does not have changes nothing. */
function choosing<Values extends Readonly<{ provider: string }>>(
  part: CascadePartValues<Values>,
  provider: string,
): CascadePartValues<Values> {
  return part.providers.some((values) => values.provider === provider)
    ? { ...part, chosen: provider }
    : part;
}

/** The chosen speech-to-text's panel after one edit of its own controls. */
function changeSpeechInput(
  values: SpeechInputValues,
  setting: SpeechInputSetting,
  value: string,
): SpeechInputValues {
  const chosen = (options: readonly string[], set: (choice: string) => SpeechInputValues) => {
    const choice = choose(options, value);

    return choice === undefined ? values : set(choice);
  };

  if (setting === "speechInputModel")
    return chosen(values.options.models, (model) =>
      values.provider === "soniox"
        ? { ...values, settings: { ...values.settings, model } }
        : { ...values, settings: { ...values.settings, model } },
    );

  return values.provider === "soniox"
    ? changeSoniox(values, setting, value)
    : changeGradium(values, setting, value);
}

/** Soniox's panel after one edit of its turn detection; Gradium's settings change nothing. */
function changeSoniox(
  values: SonioxSpeechInputValues,
  setting: SonioxTurnSetting | GradiumTurnSetting,
  value: string,
): SonioxSpeechInputValues {
  const { options } = values;
  const set = (next: Partial<SonioxSpeechInputValues["settings"]>): SonioxSpeechInputValues => ({
    ...values,
    settings: { ...values.settings, ...next },
  });

  switch (setting) {
    case "endpointSensitivity":
      return isNumberWithin(value, options.endpointSensitivity)
        ? { ...set({ endpointSensitivity: Number(value) }), endpointSensitivityInput: value }
        : { ...values, endpointSensitivityInput: value };
    case "maxEndpointDelayMs":
      return isWholeNumberWithin(value, options.maxEndpointDelayMs)
        ? { ...set({ maxEndpointDelayMs: Number(value) }), maxEndpointDelayInput: value }
        : { ...values, maxEndpointDelayInput: value };
    case "endpointLatencyAdjustmentLevel": {
      const level = choose(wholeNumbersWithin(options.endpointLatencyAdjustmentLevel), value);

      return level === undefined ? values : set({ endpointLatencyAdjustmentLevel: Number(level) });
    }

    case "delayInFrames":
    case "turnHorizon":
    case "turnThreshold":
    case "turnSteps":
      return values;
  }
}

/** Gradium's panel after one edit of its delay or turn rule; Soniox's settings change nothing. */
function changeGradium(
  values: GradiumSpeechInputValues,
  setting: SonioxTurnSetting | GradiumTurnSetting,
  value: string,
): GradiumSpeechInputValues {
  const { options } = values;
  const set = (next: Partial<GradiumSpeechInputValues["settings"]>): GradiumSpeechInputValues => ({
    ...values,
    settings: { ...values.settings, ...next },
  });
  const chosenNumber = (
    choices: readonly string[],
    apply: (choice: number) => GradiumSpeechInputValues,
  ) => {
    const choice = choose(choices, value);

    return choice === undefined ? values : apply(Number(choice));
  };

  switch (setting) {
    case "delayInFrames":
      return chosenNumber(options.delaysInFrames.map(String), (delayInFrames) =>
        set({ delayInFrames }),
      );
    case "turnHorizon":
      return chosenNumber(options.turnHorizons.map(String), (turnHorizon) => set({ turnHorizon }));
    case "turnThreshold":
      return isNumberWithin(value, options.turnThreshold)
        ? { ...set({ turnThreshold: Number(value) }), turnThresholdInput: value }
        : { ...values, turnThresholdInput: value };
    case "turnSteps":
      return chosenNumber(wholeNumbersWithin(options.turnSteps), (turnSteps) => set({ turnSteps }));
    case "endpointSensitivity":
    case "maxEndpointDelayMs":
    case "endpointLatencyAdjustmentLevel":
      return values;
  }
}

/**
 * The panel's values after one edit, in the Run's language, whose voices the voice picker offers;
 * a value outside a control's options changes nothing. A provider chosen keeps the settings it was
 * left at, and its voice switches to one that speaks the language.
 */
export function applyCascadeSettingsChange(
  current: CascadeRunSettings,
  change: CascadeSettingsChange,
  language: string,
): CascadeRunSettings {
  switch (change.setting) {
    case "speechInputProvider":
      return { ...current, speechInput: choosing(current.speechInput, change.value) };
    case "languageModelProvider":
      return { ...current, languageModel: choosing(current.languageModel, change.value) };
    case "decisionModelProvider":
      return current.decisionModel === undefined
        ? current
        : { ...current, decisionModel: choosing(current.decisionModel, change.value) };
    case "decisionThreshold":
      return current.decisionModel === undefined
        ? current
        : {
            ...current,
            decisionModel: withChosen(current.decisionModel, (values) =>
              changeDecisionThreshold(values, change.value),
            ),
          };
    case "speechOutputProvider":
      return applyCascadeLanguage(
        { ...current, speechOutput: choosing(current.speechOutput, change.value) },
        language,
      );
    case "reasoningEffort":
      return {
        ...current,
        languageModel: withChosen(current.languageModel, (values) => {
          const reasoningEffort = choose(values.options.reasoningEfforts, change.value);

          return reasoningEffort === undefined
            ? values
            : { ...values, settings: { ...values.settings, reasoningEffort } };
        }),
      };
    case "voice":
      return {
        ...current,
        speechOutput: withChosen(current.speechOutput, (values) => {
          const voice = choose(voicesIn(values, language), change.value);

          return voice === undefined
            ? values
            : { ...values, settings: { ...values.settings, voice } };
        }),
      };
    case "speechInputModel":
    case "endpointSensitivity":
    case "maxEndpointDelayMs":
    case "endpointLatencyAdjustmentLevel":
    case "delayInFrames":
    case "turnHorizon":
    case "turnThreshold":
    case "turnSteps": {
      const { setting, value } = change;

      return {
        ...current,
        speechInput: withChosen(current.speechInput, (values) =>
          changeSpeechInput(values, setting, value),
        ),
      };
    }
  }
}

/**
 * A decision model's panel after an edit of its threshold: a threshold within its bounds is taken;
 * another is kept as typed only. A decision model with no threshold changes nothing.
 */
function changeDecisionThreshold(values: DecisionModelValues, value: string): DecisionModelValues {
  if (values.threshold === null) return values;
  const threshold = { ...values.threshold, input: value };

  return isNumberWithin(value, values.threshold.bounds)
    ? { ...values, settings: { ...values.settings, threshold: Number(value) }, threshold }
    : { ...values, threshold };
}

/** Whether the chosen decision model's threshold, if it takes one, is valid as typed. */
function decisionModelReady(values: CascadeRunSettings): boolean {
  const threshold =
    values.decisionModel === undefined ? null : chosenOf(values.decisionModel).threshold;

  return threshold === null || isNumberWithin(threshold.input, threshold.bounds);
}

/**
 * Whether the Cascade panel lets a run start: the chosen speech-to-text's typed numbers are valid,
 * and the chosen decision model's threshold, if it takes one.
 */
export function cascadeSettingsReady(values: CascadeRunSettings): boolean {
  return speechInputReady(values) && decisionModelReady(values);
}

/** Whether the chosen speech-to-text's typed numbers are valid. */
function speechInputReady(values: CascadeRunSettings): boolean {
  const speechInput = chosenOf(values.speechInput);

  return speechInput.provider === "soniox"
    ? isNumberWithin(
        speechInput.endpointSensitivityInput,
        speechInput.options.endpointSensitivity,
      ) &&
        isWholeNumberWithin(
          speechInput.maxEndpointDelayInput,
          speechInput.options.maxEndpointDelayMs,
        )
    : isNumberWithin(speechInput.turnThresholdInput, speechInput.options.turnThreshold);
}

/**
 * The voice picker's groups, of the voices that speak the language: the recommended voice first,
 * when it does, then every other voice by its initial, in alphabetical order.
 */
function voiceGroups(values: SpeechOutputValues, language: string) {
  const voices = voicesIn(values, language);
  const { recommendedVoice } = values.options;
  const others = voices
    .filter((voice) => voice !== recommendedVoice)
    .toSorted((a, b) => a.localeCompare(b, "en"));
  const initials = [...new Set(others.map((voice) => voice.charAt(0).toUpperCase()))];

  return [
    ...(voices.includes(recommendedVoice)
      ? [{ label: "Recommended", options: selectOptions([recommendedVoice]) }]
      : []),
    ...initials.map((initial) => ({
      label: initial,
      options: selectOptions(others.filter((voice) => voice.charAt(0).toUpperCase() === initial)),
    })),
  ];
}

/** The panel's names of Cascade's providers. */
const providerLabels: Readonly<Record<string, string>> = {
  soniox: "Soniox",
  gradium: "Gradium",
  cerebras: "Cerebras",
  openai: "OpenAI",
  typesafe: "TypeSafe Jev",
};

export type CascadeSettingsProps = Readonly<{
  values: CascadeRunSettings;
  /** The Run's language, whose voices the voice picker offers. */
  language: string;
  /** Locks the settings while a run starts, is live or ends: its session keeps those it opened with. */
  disabled: boolean;
  onChange: (change: CascadeSettingsChange) => void;
}>;

function CascadeSettings({ values, language, disabled, onChange }: CascadeSettingsProps) {
  const speechInput = chosenOf(values.speechInput);
  const languageModel = chosenOf(values.languageModel);
  const speechOutput = chosenOf(values.speechOutput);
  const providerOptions = (part: CascadePartValues<Readonly<{ provider: string }>>) =>
    selectOptions(
      part.providers.map(({ provider }) => provider),
      providerLabels,
    );

  return (
    <>
      <LabSelectField
        disabled={disabled}
        label="Speech-to-text provider"
        name="cascadeSpeechInputProvider"
        onValueChange={(value) => onChange({ setting: "speechInputProvider", value })}
        options={providerOptions(values.speechInput)}
        value={values.speechInput.chosen}
      />
      <LabSelectField
        disabled={disabled}
        label="Speech-to-text model"
        name="cascadeSpeechInputModel"
        onValueChange={(value) => onChange({ setting: "speechInputModel", value })}
        options={selectOptions(speechInput.options.models)}
        value={speechInput.settings.model}
      />
      {speechInput.provider === "soniox" ? (
        <SonioxTurnDetection values={speechInput} disabled={disabled} onChange={onChange} />
      ) : (
        <GradiumTurnDetection values={speechInput} disabled={disabled} onChange={onChange} />
      )}
      <LabSelectField
        disabled={disabled}
        label="Language model provider"
        name="cascadeLanguageModelProvider"
        onValueChange={(value) => onChange({ setting: "languageModelProvider", value })}
        options={providerOptions(values.languageModel)}
        value={values.languageModel.chosen}
      />
      <p className="run-setting-note">
        {languageModel.settings.provider}/{languageModel.settings.model}
      </p>
      <LabSelectField
        disabled={disabled}
        label="Reasoning effort"
        name="cascadeReasoningEffort"
        onValueChange={(value) => onChange({ setting: "reasoningEffort", value })}
        options={selectOptions(languageModel.options.reasoningEfforts)}
        value={languageModel.settings.reasoningEffort}
      />
      {values.decisionModel === undefined ? null : (
        <DecisionModelSettings
          part={values.decisionModel}
          disabled={disabled}
          onChange={onChange}
          providerOptions={providerOptions(values.decisionModel)}
        />
      )}
      <LabSelectField
        disabled={disabled}
        label="Text-to-speech provider"
        name="cascadeSpeechOutputProvider"
        onValueChange={(value) => onChange({ setting: "speechOutputProvider", value })}
        options={providerOptions(values.speechOutput)}
        value={values.speechOutput.chosen}
      />
      <LabSelectField
        disabled={disabled}
        label="Voice"
        name="cascadeVoice"
        onValueChange={(value) => onChange({ setting: "voice", value })}
        groups={voiceGroups(speechOutput, language)}
        value={speechOutput.settings.voice}
      />
    </>
  );
}

/**
 * The decision model, which judges each turn of a combination that observes, such as ordered
 * steps: its provider, its model, and the threshold of one whose answers are probabilities.
 */
function DecisionModelSettings({
  part,
  disabled,
  onChange,
  providerOptions,
}: Readonly<{
  part: CascadePartValues<DecisionModelValues>;
  disabled: boolean;
  onChange: (change: CascadeSettingsChange) => void;
  providerOptions: readonly Readonly<{ label: string; value: string }>[];
}>) {
  const decisionModel = chosenOf(part);
  const { threshold } = decisionModel;
  const thresholdValid = threshold === null || isNumberWithin(threshold.input, threshold.bounds);

  return (
    <>
      <LabSelectField
        disabled={disabled}
        label="Decision model provider"
        name="cascadeDecisionModelProvider"
        onValueChange={(value) => onChange({ setting: "decisionModelProvider", value })}
        options={providerOptions}
        value={part.chosen}
      />
      <p className="run-setting-note">
        {decisionModel.settings.provider}/{decisionModel.settings.model}
      </p>
      {threshold === null ? null : (
        <Field className="run-setting-field">
          <FieldLabel htmlFor="cascade-decision-threshold">Decision threshold</FieldLabel>
          <input
            id="cascade-decision-threshold"
            aria-invalid={!thresholdValid}
            className="live-number-input"
            type="number"
            disabled={disabled}
            min={threshold.bounds.minimum}
            max={threshold.bounds.maximum}
            step={decisionThresholdStep}
            value={threshold.input}
            onChange={(event) =>
              onChange({ setting: "decisionThreshold", value: event.currentTarget.value })
            }
          />
          {thresholdValid ? null : (
            <p role="alert">
              Enter a number from {threshold.bounds.minimum} to {threshold.bounds.maximum}.
            </p>
          )}
        </Field>
      )}
    </>
  );
}

type TurnDetectionProps<Values> = Readonly<{
  values: Values;
  disabled: boolean;
  onChange: (change: CascadeSettingsChange) => void;
}>;

/** Soniox's turn detection: its endpoint sensitivity, longest delay and latency adjustment. */
function SonioxTurnDetection({
  values,
  disabled,
  onChange,
}: TurnDetectionProps<SonioxSpeechInputValues>) {
  const { options, settings, endpointSensitivityInput, maxEndpointDelayInput } = values;
  const sensitivity = options.endpointSensitivity;
  const delay = options.maxEndpointDelayMs;
  const sensitivityValid = isNumberWithin(endpointSensitivityInput, sensitivity);
  const delayValid = isWholeNumberWithin(maxEndpointDelayInput, delay);

  return (
    <>
      <Field className="run-setting-field">
        <FieldLabel htmlFor="cascade-endpoint-sensitivity">Endpoint sensitivity</FieldLabel>
        <input
          id="cascade-endpoint-sensitivity"
          aria-invalid={!sensitivityValid}
          className="live-number-input"
          type="number"
          disabled={disabled}
          min={sensitivity.minimum}
          max={sensitivity.maximum}
          step={endpointSensitivityStep}
          value={endpointSensitivityInput}
          onChange={(event) =>
            onChange({ setting: "endpointSensitivity", value: event.currentTarget.value })
          }
        />
        {sensitivityValid ? null : (
          <p role="alert">
            Enter a number from {sensitivity.minimum} to {sensitivity.maximum}.
          </p>
        )}
      </Field>
      <Field className="run-setting-field">
        <FieldLabel htmlFor="cascade-max-endpoint-delay">Max endpoint delay (ms)</FieldLabel>
        <input
          id="cascade-max-endpoint-delay"
          aria-invalid={!delayValid}
          className="live-number-input"
          type="number"
          disabled={disabled}
          min={delay.minimum}
          max={delay.maximum}
          step={maxEndpointDelayStepMs}
          value={maxEndpointDelayInput}
          onChange={(event) =>
            onChange({ setting: "maxEndpointDelayMs", value: event.currentTarget.value })
          }
        />
        {delayValid ? null : (
          <p role="alert">
            Enter a whole number from {delay.minimum} to {delay.maximum}.
          </p>
        )}
      </Field>
      <LabSelectField
        disabled={disabled}
        label="Endpoint latency adjustment"
        name="endpointLatencyAdjustmentLevel"
        onValueChange={(value) => onChange({ setting: "endpointLatencyAdjustmentLevel", value })}
        options={selectOptions(wholeNumbersWithin(options.endpointLatencyAdjustmentLevel))}
        value={String(settings.endpointLatencyAdjustmentLevel)}
      />
    </>
  );
}

/**
 * Gradium's delay, and Cascade's turn rule over the probabilities Gradium reports that the
 * participant stopped: its horizon, threshold and steps in a row.
 */
function GradiumTurnDetection({
  values,
  disabled,
  onChange,
}: TurnDetectionProps<GradiumSpeechInputValues>) {
  const { options, settings, turnThresholdInput } = values;
  const threshold = options.turnThreshold;
  const thresholdValid = isNumberWithin(turnThresholdInput, threshold);

  return (
    <>
      <LabSelectField
        disabled={disabled}
        label="Delay (80 ms frames)"
        name="gradiumDelayInFrames"
        onValueChange={(value) => onChange({ setting: "delayInFrames", value })}
        options={selectOptions(options.delaysInFrames.map(String))}
        value={String(settings.delayInFrames)}
      />
      <LabSelectField
        disabled={disabled}
        label="Turn horizon (s)"
        name="gradiumTurnHorizon"
        onValueChange={(value) => onChange({ setting: "turnHorizon", value })}
        options={selectOptions(options.turnHorizons.map(String))}
        value={String(settings.turnHorizon)}
      />
      <Field className="run-setting-field">
        <FieldLabel htmlFor="cascade-turn-threshold">Turn threshold</FieldLabel>
        <input
          id="cascade-turn-threshold"
          aria-invalid={!thresholdValid}
          className="live-number-input"
          type="number"
          disabled={disabled}
          min={threshold.minimum}
          max={threshold.maximum}
          step={turnThresholdStep}
          value={turnThresholdInput}
          onChange={(event) =>
            onChange({ setting: "turnThreshold", value: event.currentTarget.value })
          }
        />
        {thresholdValid ? null : (
          <p role="alert">
            Enter a number from {threshold.minimum} to {threshold.maximum}.
          </p>
        )}
      </Field>
      <LabSelectField
        disabled={disabled}
        label="Turn steps"
        name="gradiumTurnSteps"
        onValueChange={(value) => onChange({ setting: "turnSteps", value })}
        options={selectOptions(wholeNumbersWithin(options.turnSteps))}
        value={String(settings.turnSteps)}
      />
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Realtime

/** Realtime's settings, as the Start carries them (`worker/providers/openaiRealtime/settings.ts`). */
const RealtimeSettingsValues = Schema.Struct({
  model: Schema.String,
  reasoningEffort: Schema.String,
  voice: Schema.String,
  speed: Schema.Finite,
  inputNoiseReduction: Schema.String,
  semanticVadEagerness: Schema.String,
  maxOutputTokens: Schema.Union([Schema.Int, Schema.Literal("inf")]),
  truncation: Schema.String,
});

/** Realtime's recommended settings, every one the panel shows, and no other. */
const decodeRealtimeRecommended = Schema.decodeUnknownOption(RealtimeSettingsValues, {
  onExcessProperty: "error",
});

/** What Realtime's catalog entry offers each of its settings. */
type RealtimeOptions = Readonly<{
  models: readonly string[];
  reasoningEfforts: readonly string[];
  voices: readonly string[];
  speed: LabSettingBounds;
  inputNoiseReductions: readonly string[];
  semanticVadEagernesses: readonly string[];
  /** The bounds of a finite output limit, in tokens per reply. */
  outputTokens: LabSettingBounds;
  /** The finite output limit the panel falls back to: the recommended one, or the least. */
  recommendedOutputTokens: number;
  /** Whether the output limit may be unlimited (`inf`). */
  unlimitedOutput: boolean;
  truncations: readonly string[];
}>;

/** The Realtime panel's values. */
export type RealtimeRunSettings = Readonly<{
  options: RealtimeOptions;
  settings: LabRealtimeSettings;
  /** The output limit as typed, which may not yet be a valid limit. */
  outputCapInput: string;
}>;

/**
 * The Realtime panel's values from its provider's catalog entry, starting from the settings it
 * recommends; null when the entry does not describe the settings the panel shows.
 */
export function createRealtimeRunSettings(
  provider: LabProviderSettings,
): RealtimeRunSettings | null {
  const speed = provider.bounds("speed");
  const outputTokens = provider.bounds("maxOutputTokens");

  return Option.match(decodeRealtimeRecommended(provider.recommended), {
    onNone: () => null,
    onSome: (settings) => {
      if (speed === null || outputTokens === null) return null;
      const recommendedOutputTokens =
        settings.maxOutputTokens === "inf" ? outputTokens.minimum : settings.maxOutputTokens;

      return {
        options: {
          models: provider.choices("model"),
          reasoningEfforts: provider.choices("reasoningEffort"),
          voices: provider.choices("voice"),
          speed,
          inputNoiseReductions: provider.choices("inputNoiseReduction"),
          semanticVadEagernesses: provider.choices("semanticVadEagerness"),
          outputTokens,
          recommendedOutputTokens,
          unlimitedOutput: provider.choices("maxOutputTokens").includes("inf"),
          truncations: provider.choices("truncation"),
        },
        settings,
        outputCapInput: String(recommendedOutputTokens),
      };
    },
  });
}

/** One edit of a Realtime panel control, which `applyRealtimeSettingsChange` applies. */
export type RealtimeSettingsChange =
  | {
      setting:
        | "model"
        | "reasoningEffort"
        | "voice"
        | "inputNoiseReduction"
        | "semanticVadEagerness"
        | "truncation";
      value: string;
    }
  | { setting: "speed"; value: number }
  | { setting: "outputCapMode"; value: string }
  | { setting: "outputCapInput"; value: string };

/** The panel's labels for Realtime's noise reductions and truncations. */
const noiseReductionLabels: Readonly<Record<string, string>> = {
  off: "Off",
  near_field: "Near field",
  far_field: "Far field",
};

const truncationLabels: Readonly<Record<string, string>> = {
  auto: "Auto",
  disabled: "Disabled",
};

/** The speaking speed's step: the panel's own. */
const speedStep = 0.05;

/** The panel's values after one edit; a value outside a control's options changes nothing. */
export function applyRealtimeSettingsChange(
  current: RealtimeRunSettings,
  change: RealtimeSettingsChange,
): RealtimeRunSettings {
  const { options } = current;
  const withSetting = (next: Partial<LabRealtimeSettings>): RealtimeRunSettings => ({
    ...current,
    settings: { ...current.settings, ...next },
  });

  const chosen = (values: readonly string[], set: (value: string) => RealtimeRunSettings) => {
    const value = choose(values, String(change.value));

    return value === undefined ? current : set(value);
  };

  switch (change.setting) {
    case "model":
      return chosen(options.models, (model) => withSetting({ model }));
    case "reasoningEffort":
      return chosen(options.reasoningEfforts, (reasoningEffort) =>
        withSetting({ reasoningEffort }),
      );
    case "voice":
      return chosen(options.voices, (voice) => withSetting({ voice }));
    case "inputNoiseReduction":
      return chosen(options.inputNoiseReductions, (inputNoiseReduction) =>
        withSetting({ inputNoiseReduction }),
      );
    case "semanticVadEagerness":
      return chosen(options.semanticVadEagernesses, (semanticVadEagerness) =>
        withSetting({ semanticVadEagerness }),
      );
    case "truncation":
      return chosen(options.truncations, (truncation) => withSetting({ truncation }));
    case "speed":
      return Number.isFinite(change.value) &&
        change.value >= options.speed.minimum &&
        change.value <= options.speed.maximum
        ? withSetting({ speed: change.value })
        : current;
    case "outputCapMode": {
      if (change.value === "inf")
        return options.unlimitedOutput ? withSetting({ maxOutputTokens: "inf" }) : current;

      if (change.value !== "finite") return current;

      return isWholeNumberWithin(current.outputCapInput, options.outputTokens)
        ? withSetting({ maxOutputTokens: Number(current.outputCapInput) })
        : {
            ...withSetting({ maxOutputTokens: options.recommendedOutputTokens }),
            outputCapInput: String(options.recommendedOutputTokens),
          };
    }

    case "outputCapInput":
      return isWholeNumberWithin(change.value, options.outputTokens)
        ? {
            ...withSetting({ maxOutputTokens: Number(change.value) }),
            outputCapInput: change.value,
          }
        : { ...current, outputCapInput: change.value };
  }
}

/** Whether the Realtime panel lets a run start: a finite output limit must be valid as typed. */
export function realtimeSettingsReady({
  options,
  settings,
  outputCapInput,
}: RealtimeRunSettings): boolean {
  return (
    settings.maxOutputTokens === "inf" || isWholeNumberWithin(outputCapInput, options.outputTokens)
  );
}

export type RealtimeSettingsProps = Readonly<{
  values: RealtimeRunSettings;
  /** Locks the output limit and truncation, which a live run may still change for the next run. */
  outputSettingsDisabled: boolean;
  onChange: (change: RealtimeSettingsChange) => void;
}>;

function RealtimeSettings({ values, outputSettingsDisabled, onChange }: RealtimeSettingsProps) {
  const { options, settings, outputCapInput } = values;
  const outputCapValid = isWholeNumberWithin(outputCapInput, options.outputTokens);

  return (
    <>
      <LabSelectField
        disabled={false}
        label="Model"
        name="realtimeModel"
        onValueChange={(value) => onChange({ setting: "model", value })}
        options={selectOptions(options.models)}
        value={settings.model}
      />
      <LabSelectField
        disabled={false}
        label="Reasoning effort"
        name="reasoningEffort"
        onValueChange={(value) => onChange({ setting: "reasoningEffort", value })}
        options={selectOptions(options.reasoningEfforts)}
        value={settings.reasoningEffort}
      />
      <LabSelectField
        disabled={false}
        label="Voice"
        name="voice"
        onValueChange={(value) => onChange({ setting: "voice", value })}
        options={selectOptions(options.voices)}
        value={settings.voice}
      />
      <Field className="run-setting-field">
        <FieldLabel htmlFor="lab-speech-speed">Speaking speed</FieldLabel>
        <input
          className="live-speed-input"
          id="lab-speech-speed"
          name="speed"
          type="number"
          min={options.speed.minimum}
          max={options.speed.maximum}
          step={speedStep}
          value={settings.speed}
          onChange={(event) =>
            onChange({ setting: "speed", value: event.currentTarget.valueAsNumber })
          }
        />
      </Field>
      <LabSelectField
        disabled={false}
        label="Input noise reduction"
        name="inputNoiseReduction"
        onValueChange={(value) => onChange({ setting: "inputNoiseReduction", value })}
        options={selectOptions(options.inputNoiseReductions, noiseReductionLabels)}
        value={settings.inputNoiseReduction}
      />
      <LabSelectField
        disabled={false}
        label="Semantic VAD eagerness"
        name="semanticVadEagerness"
        onValueChange={(value) => onChange({ setting: "semanticVadEagerness", value })}
        options={selectOptions(options.semanticVadEagernesses)}
        value={settings.semanticVadEagerness}
      />
      <LabSelectField
        disabled={outputSettingsDisabled}
        label="Output limit"
        name="outputCapMode"
        onValueChange={(value) => onChange({ setting: "outputCapMode", value })}
        options={[
          { label: "Finite", value: "finite" },
          ...(options.unlimitedOutput ? [{ label: "Unlimited", value: "inf" }] : []),
        ]}
        value={settings.maxOutputTokens === "inf" ? "inf" : "finite"}
      />
      {settings.maxOutputTokens === "inf" ? null : (
        <Field className="run-setting-field">
          <FieldLabel htmlFor="output-token-cap">Output tokens per response</FieldLabel>
          <input
            id="output-token-cap"
            aria-invalid={!outputCapValid}
            className="live-number-input"
            type="number"
            disabled={outputSettingsDisabled}
            min={options.outputTokens.minimum}
            max={options.outputTokens.maximum}
            step={1}
            value={outputCapInput}
            onChange={(event) =>
              onChange({ setting: "outputCapInput", value: event.currentTarget.value })
            }
          />
          {outputCapValid ? null : (
            <p role="alert">
              Enter a whole number from {options.outputTokens.minimum} to{" "}
              {options.outputTokens.maximum}.
            </p>
          )}
        </Field>
      )}
      <LabSelectField
        disabled={outputSettingsDisabled}
        label="Conversation truncation"
        name="truncation"
        onValueChange={(value) => onChange({ setting: "truncation", value })}
        options={selectOptions(options.truncations, truncationLabels)}
        value={settings.truncation}
      />
    </>
  );
}
