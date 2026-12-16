/**
 * Cascade's execution settings, which a start request carries as opaque data: one group per part,
 * each naming its provider in `provider` with every one of that provider's settings beside it.
 * Cascade refuses a Start that leaves a group or a setting out, names a value a provider does not
 * take or a field it does not declare, before provider work. Runtime's catalog publishes each
 * provider's settings as their flat strict JSON Schema, with the settings it recommends to start
 * from and the languages it supports, and the Start's whole settings composed from them.
 *
 * - `speechInput`, Soniox real-time speech-to-text: its model and its turn detection
 *   (https://soniox.com/docs/stt/rt/endpoint-detection): `endpointSensitivity`, -1 to 1, how
 *   readily a pause ends the turn, lower waiting longer; `maxEndpointDelayMs`, 500 to 3000, the
 *   longest Soniox waits after speech before it ends the turn; `endpointLatencyAdjustmentLevel`,
 *   0 to 3, higher ending turns sooner.
 * - `languageModel`, Cerebras Chat Completions: its model, `qwen-3.8-27b`, and the reasoning
 *   efforts it takes, which also set how many tokens a reply may take
 *   (`cerebrasChatCompletions.ts`).
 * - `speechOutput`, Soniox real-time text-to-speech: its model, `tts-rt-v2`, and its voice.
 *
 * The audio formats are the media profile's, and Soniox's endpoint detection is always on. The
 * language is the Run's, the Start's own `language`: both speech parts take it.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: none
 */
import { Option, Schema } from "effect";
import type { ProviderLanguages } from "../../shared/contracts/languages.ts";
import { sonioxSpeechOutputVoices } from "./sonioxVoices.ts";

/** Soniox real-time speech-to-text models that take every turn-detection setting below. */
const sonioxSpeechInputModels = Object.freeze(["stt-rt-v5", "stt-rt-v6"] as const);

/** The one Soniox real-time text-to-speech model. */
const sonioxSpeechOutputModel = "tts-rt-v2";

/** The one Cerebras model Cascade runs on. */
const cerebrasModel = "qwen-3.8-27b";

/** The reasoning efforts `qwen-3.8-27b` takes; it refuses `minimal` and `xhigh`. */
const cerebrasReasoningEfforts = Object.freeze(["none", "low", "medium", "high"] as const);

export type CerebrasReasoningEffort = (typeof cerebrasReasoningEfforts)[number];

export const sonioxSpeechInputSettingsSchema = Schema.Struct({
  provider: Schema.Literal("soniox"),
  model: Schema.Literals(sonioxSpeechInputModels),
  endpointSensitivity: Schema.Finite.check(Schema.isBetween({ minimum: -1, maximum: 1 })),
  maxEndpointDelayMs: Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 3_000 })),
  endpointLatencyAdjustmentLevel: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
});

export type SonioxSpeechInputSettings = typeof sonioxSpeechInputSettingsSchema.Type;

export const cerebrasSettingsSchema = Schema.Struct({
  provider: Schema.Literal("cerebras"),
  model: Schema.Literal(cerebrasModel),
  reasoningEffort: Schema.Literals(cerebrasReasoningEfforts),
});

export type CerebrasSettings = typeof cerebrasSettingsSchema.Type;

export const sonioxSpeechOutputSettingsSchema = Schema.Struct({
  provider: Schema.Literal("soniox"),
  model: Schema.Literal(sonioxSpeechOutputModel),
  voice: Schema.Literals(sonioxSpeechOutputVoices),
});

export type SonioxSpeechOutputSettings = typeof sonioxSpeechOutputSettingsSchema.Type;

/** The Start's whole settings: one group per part. */
export const cascadeExecutionSettingsSchema = Schema.Struct({
  speechInput: sonioxSpeechInputSettingsSchema,
  languageModel: cerebrasSettingsSchema,
  speechOutput: sonioxSpeechOutputSettingsSchema,
});

export type CascadeExecutionSettings = typeof cascadeExecutionSettingsSchema.Type;

/**
 * Soniox speech-to-text's recommended settings, a starting point for an interview, whose
 * participant often pauses mid-answer to think, from Soniox's docs
 * (https://soniox.com/docs/stt/rt/endpoint-detection, https://soniox.com/docs/stt/models):
 * - `stt-rt-v6`, its latest model: Soniox removes v5 on 2027-02-01 and sends its requests to v6.
 * - Sensitivity -0.3: a negative sensitivity makes an endpoint less likely, and Soniox suggests one,
 *   such as -0.3, for speakers who pause often mid-sentence.
 * - Latency adjustment 0, Soniox's default semantic endpointing: Soniox advises against a negative
 *   sensitivity with a higher level, as the two work against each other.
 * - Up to 3000 ms after speech, the longest Soniox allows: a higher bound gives its model more time
 *   to decide whether the participant has finished.
 *
 * Soniox's endpointing is semantic: its model, not Runtime, decides from pauses, intonation and
 * context when the participant's turn ends. A caller tunes these settings to its participants.
 */
export const sonioxSpeechInputRecommended: SonioxSpeechInputSettings = Object.freeze({
  provider: "soniox",
  model: "stt-rt-v6",
  endpointSensitivity: -0.3,
  maxEndpointDelayMs: 3_000,
  endpointLatencyAdjustmentLevel: 0,
});

/** Cerebras's recommended settings: no reasoning, so that the agent answers at once. */
export const cerebrasRecommended: CerebrasSettings = Object.freeze({
  provider: "cerebras",
  model: "qwen-3.8-27b",
  reasoningEffort: "none",
});

/** Soniox text-to-speech's recommended settings: the voice Adrian. */
export const sonioxSpeechOutputRecommended: SonioxSpeechOutputSettings = Object.freeze({
  provider: "soniox",
  model: "tts-rt-v2",
  voice: "Adrian",
});

export const cascadeRecommendedSettings: CascadeExecutionSettings = Object.freeze({
  speechInput: sonioxSpeechInputRecommended,
  languageModel: cerebrasRecommended,
  speechOutput: sonioxSpeechOutputRecommended,
});

/**
 * The languages Soniox hears and speaks for a Run: English and French, as Soniox names them.
 * Every voice speaks both.
 */
export const sonioxLanguages: ProviderLanguages = Object.freeze({
  supported: Object.freeze(["en", "fr"]),
});

/**
 * A start request's settings arrive as JSON, and are read from their JSON text: inherited fields
 * are not settings, and any field Cascade does not declare is refused.
 */
const decodeRequested = Schema.decodeUnknownOption(
  Schema.fromJsonString(cascadeExecutionSettingsSchema),
  { onExcessProperty: "error" },
);

/**
 * The settings a Run uses: the request's, or `null` when it leaves a group or a setting out, names
 * a provider, a field or a value Cascade does not take.
 */
export function decodeCascadeExecutionSettings(
  requested: Schema.Json,
): CascadeExecutionSettings | null {
  return Option.getOrNull(decodeRequested(JSON.stringify(requested)));
}

/**
 * The three parts' providers and models, as the Run's summary names them, such as
 * `soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · soniox/tts-rt-v2`.
 */
export function cascadeModelSummary(settings: CascadeExecutionSettings): string {
  return [settings.speechInput, settings.languageModel, settings.speechOutput]
    .map(({ provider, model }) => `${provider}/${model}`)
    .join(" · ");
}
