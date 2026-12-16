import type { ReactNode } from "react";
import { Option, Schema } from "effect";

import { Field, FieldLabel } from "@/apps/lab/components/ui/field";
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
 * The Cascade panel, holding the settings of Cascade's three parts: Soniox's speech-to-text model
 * and turn detection, Cerebras's reasoning effort and Soniox's voice. The shared language and
 * interruption controls stay the page's.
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
const LabCascadeSpeechInput = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  endpointSensitivity: Schema.Finite,
  maxEndpointDelayMs: Schema.Int,
  endpointLatencyAdjustmentLevel: Schema.Int,
});

/** Cerebras's settings, as the Start carries them. */
const LabCascadeLanguageModel = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  reasoningEffort: Schema.String,
});

/** Soniox text-to-speech's settings, as the Start carries them. */
const LabCascadeSpeechOutput = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  voice: Schema.String,
});

/** Each part's recommended settings, every one the panel shows, and no other. */
const decodeSpeechInputRecommended = Schema.decodeUnknownOption(LabCascadeSpeechInput, {
  onExcessProperty: "error",
});

const decodeLanguageModelRecommended = Schema.decodeUnknownOption(LabCascadeLanguageModel, {
  onExcessProperty: "error",
});

const decodeSpeechOutputRecommended = Schema.decodeUnknownOption(LabCascadeSpeechOutput, {
  onExcessProperty: "error",
});

/** Cascade's settings, one group per part, as the Start carries them. */
type LabCascadeSettings = Readonly<{
  speechInput: typeof LabCascadeSpeechInput.Type;
  languageModel: typeof LabCascadeLanguageModel.Type;
  speechOutput: typeof LabCascadeSpeechOutput.Type;
}>;

/** What the parts' catalog entries offer each of their settings. */
type CascadeOptions = Readonly<{
  speechInputModels: readonly string[];
  endpointSensitivity: LabSettingBounds;
  maxEndpointDelayMs: LabSettingBounds;
  endpointLatencyAdjustmentLevel: LabSettingBounds;
  reasoningEfforts: readonly string[];
  voices: readonly string[];
  /** The voice Soniox's entry recommends, which the voice picker offers first. */
  recommendedVoice: string;
}>;

/** The Cascade panel's values. */
export type CascadeRunSettings = Readonly<{
  options: CascadeOptions;
  settings: LabCascadeSettings;
  /** The endpoint sensitivity as typed, which may not yet be a valid sensitivity. */
  endpointSensitivityInput: string;
  /** The longest endpoint delay as typed, which may not yet be a valid delay. */
  maxEndpointDelayInput: string;
}>;

/** Cascade's parts' providers in Runtime's catalog, as Lab's panels read them. */
export type CascadePartSettings = Readonly<{
  speechInput: LabProviderSettings;
  languageModel: LabProviderSettings;
  speechOutput: LabProviderSettings;
}>;

/**
 * The Cascade panel's values from its parts' catalog entries, starting from the settings each
 * recommends; null when an entry does not describe the settings the panel shows.
 */
export function createCascadeRunSettings(parts: CascadePartSettings): CascadeRunSettings | null {
  const endpointSensitivity = parts.speechInput.bounds("endpointSensitivity");
  const maxEndpointDelayMs = parts.speechInput.bounds("maxEndpointDelayMs");
  const endpointLatencyAdjustmentLevel = parts.speechInput.bounds("endpointLatencyAdjustmentLevel");
  const speechInput = Option.getOrNull(decodeSpeechInputRecommended(parts.speechInput.recommended));
  const languageModel = Option.getOrNull(
    decodeLanguageModelRecommended(parts.languageModel.recommended),
  );
  const speechOutput = Option.getOrNull(
    decodeSpeechOutputRecommended(parts.speechOutput.recommended),
  );

  if (
    speechInput === null ||
    languageModel === null ||
    speechOutput === null ||
    endpointSensitivity === null ||
    maxEndpointDelayMs === null ||
    endpointLatencyAdjustmentLevel === null
  )
    return null;

  return {
    options: {
      speechInputModels: parts.speechInput.choices("model"),
      endpointSensitivity,
      maxEndpointDelayMs,
      endpointLatencyAdjustmentLevel,
      reasoningEfforts: parts.languageModel.choices("reasoningEffort"),
      voices: parts.speechOutput.choices("voice"),
      recommendedVoice: speechOutput.voice,
    },
    settings: { speechInput, languageModel, speechOutput },
    endpointSensitivityInput: String(speechInput.endpointSensitivity),
    maxEndpointDelayInput: String(speechInput.maxEndpointDelayMs),
  };
}

/** One edit of a Cascade panel control, which `applyCascadeSettingsChange` applies. */
export type CascadeSettingsChange = Readonly<{
  setting:
    | "speechInputModel"
    | "endpointSensitivity"
    | "maxEndpointDelayMs"
    | "endpointLatencyAdjustmentLevel"
    | "reasoningEffort"
    | "voice";
  value: string;
}>;

/** The panel's steps for the endpoint sensitivity and the longest endpoint delay: its own. */
const endpointSensitivityStep = 0.1;
const maxEndpointDelayStepMs = 100;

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

/** The panel's values after one edit; a value outside a control's options changes nothing. */
export function applyCascadeSettingsChange(
  current: CascadeRunSettings,
  change: CascadeSettingsChange,
): CascadeRunSettings {
  const { options, settings } = current;
  const speechInput = (next: Partial<LabCascadeSettings["speechInput"]>): CascadeRunSettings => ({
    ...current,
    settings: { ...settings, speechInput: { ...settings.speechInput, ...next } },
  });

  const chosen = (values: readonly string[], set: (value: string) => CascadeRunSettings) => {
    const value = choose(values, change.value);

    return value === undefined ? current : set(value);
  };

  switch (change.setting) {
    case "speechInputModel":
      return chosen(options.speechInputModels, (model) => speechInput({ model }));
    case "endpointSensitivity":
      return isNumberWithin(change.value, options.endpointSensitivity)
        ? {
            ...speechInput({ endpointSensitivity: Number(change.value) }),
            endpointSensitivityInput: change.value,
          }
        : { ...current, endpointSensitivityInput: change.value };
    case "maxEndpointDelayMs":
      return isWholeNumberWithin(change.value, options.maxEndpointDelayMs)
        ? {
            ...speechInput({ maxEndpointDelayMs: Number(change.value) }),
            maxEndpointDelayInput: change.value,
          }
        : { ...current, maxEndpointDelayInput: change.value };
    case "endpointLatencyAdjustmentLevel":
      return chosen(wholeNumbersWithin(options.endpointLatencyAdjustmentLevel), (level) =>
        speechInput({ endpointLatencyAdjustmentLevel: Number(level) }),
      );
    case "reasoningEffort":
      return chosen(options.reasoningEfforts, (reasoningEffort) => ({
        ...current,
        settings: { ...settings, languageModel: { ...settings.languageModel, reasoningEffort } },
      }));
    case "voice":
      return chosen(options.voices, (voice) => ({
        ...current,
        settings: { ...settings, speechOutput: { ...settings.speechOutput, voice } },
      }));
  }
}

/** Whether the Cascade panel lets a run start: its typed numbers must be valid as typed. */
export function cascadeSettingsReady({
  options,
  endpointSensitivityInput,
  maxEndpointDelayInput,
}: CascadeRunSettings): boolean {
  return (
    isNumberWithin(endpointSensitivityInput, options.endpointSensitivity) &&
    isWholeNumberWithin(maxEndpointDelayInput, options.maxEndpointDelayMs)
  );
}

/**
 * The voice picker's groups: the recommended voice first, then every other voice by its initial,
 * in alphabetical order.
 */
function voiceGroups({ voices, recommendedVoice }: CascadeOptions) {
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

export type CascadeSettingsProps = Readonly<{
  values: CascadeRunSettings;
  /** Locks the settings while a run starts, is live or ends: its session keeps those it opened with. */
  disabled: boolean;
  onChange: (change: CascadeSettingsChange) => void;
}>;

function CascadeSettings({ values, disabled, onChange }: CascadeSettingsProps) {
  const { options, settings, endpointSensitivityInput, maxEndpointDelayInput } = values;
  const sensitivity = options.endpointSensitivity;
  const delay = options.maxEndpointDelayMs;
  const sensitivityValid = isNumberWithin(endpointSensitivityInput, sensitivity);
  const delayValid = isWholeNumberWithin(maxEndpointDelayInput, delay);

  return (
    <>
      <LabSelectField
        disabled={disabled}
        label="Speech-to-text model"
        name="cascadeSpeechInputModel"
        onValueChange={(value) => onChange({ setting: "speechInputModel", value })}
        options={selectOptions(options.speechInputModels)}
        value={settings.speechInput.model}
      />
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
        value={String(settings.speechInput.endpointLatencyAdjustmentLevel)}
      />
      <p className="run-setting-note">
        {settings.languageModel.provider}/{settings.languageModel.model}
      </p>
      <LabSelectField
        disabled={disabled}
        label="Reasoning effort"
        name="cascadeReasoningEffort"
        onValueChange={(value) => onChange({ setting: "reasoningEffort", value })}
        options={selectOptions(options.reasoningEfforts)}
        value={settings.languageModel.reasoningEffort}
      />
      <LabSelectField
        disabled={disabled}
        label="Voice"
        name="cascadeVoice"
        onValueChange={(value) => onChange({ setting: "voice", value })}
        groups={voiceGroups(options)}
        value={settings.speechOutput.voice}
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
