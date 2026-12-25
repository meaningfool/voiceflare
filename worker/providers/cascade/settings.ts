/**
 * Cascade's execution settings, which a start request carries as opaque data: one group per part,
 * each naming its provider in `provider` with every one of that provider's settings beside it.
 * Cascade refuses a Start that leaves a group or a setting out, names a value a provider does not
 * take or a field it does not declare, before provider work. Runtime's catalog publishes each
 * provider's settings as their flat strict JSON Schema, with the settings it recommends to start
 * from and the languages it supports, and the Start's whole settings composed from them.
 *
 * - `speechInput`, on one of two providers:
 *   - Soniox real-time speech-to-text: its model and its turn detection
 *     (https://soniox.com/docs/stt/rt/endpoint-detection): `endpointSensitivity`, -1 to 1, how
 *     readily a pause ends the turn, lower waiting longer; `maxEndpointDelayMs`, 500 to 3000, the
 *     longest Soniox waits after speech before it ends the turn; `endpointLatencyAdjustmentLevel`,
 *     0 to 3, higher ending turns sooner.
 *   - Gradium speech-to-text: its model, `default`, how many 80 ms frames it waits before it
 *     commits text (`delayInFrames`), and the turn rule Cascade applies to the probabilities
 *     Gradium reports that the participant stopped (`gradiumSpeechInput.ts`): `turnHorizon`, the
 *     horizon in seconds whose probability the rule reads, `turnThreshold`, 0 to 1, the
 *     probability a step must exceed, and `turnSteps`, 1 to 10, how many steps in a row must.
 * - `languageModel`, on one of two providers:
 *   - Cerebras Chat Completions: its model, `qwen-3.8-27b`, and the reasoning efforts it takes,
 *     which also set how many tokens a reply may take (`cerebrasWire.ts`).
 *   - OpenAI Responses: its model, `gpt-5.4-mini-2026-03-17`, and the reasoning efforts it takes,
 *     with no output cap (`openaiResponsesWire.ts`).
 * - `decisionModel`, only for a conversation that observes, such as ordered steps, on one of three
 *   providers, each with its own settings, apart from `languageModel`'s (`decisionModel.ts`):
 *   - Cerebras's `qwen-3.8-27b` or OpenAI's `gpt-5.4-mini-2026-03-17`, each at the one reasoning
 *     effort v1 takes, `none`.
 *   - TypeSafe's Jev, `jev-latest`, a classifier that answers each question with the probability
 *     that it is true, and its `threshold`, 0 to 1, the probability at which Cascade takes the
 *     answer as true, as it keeps Gradium's `turnThreshold` (`typesafeObservation.ts`). It takes no
 *     reasoning effort.
 *
 *   A conversation that does not observe, such as provider-led, takes no `decisionModel` and
 *   refuses one.
 * - `speechOutput`, on one of two providers:
 *   - Soniox real-time text-to-speech: its model, `tts-rt-v2`, and its voice; every voice speaks
 *     each language.
 *   - Gradium text-to-speech: its model, `default`, and its voice, each of which speaks one
 *     language: Everly English, Manon French. A Start naming a voice in another language is
 *     refused (`unsupported_voice:<voice>:<language>`).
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

/** Gradium's speech-to-text and text-to-speech model: `default`, the only one it names. */
const gradiumModel = "default";

/**
 * How many 80 ms frames Gradium's speech-to-text may wait before it commits text, as its
 * documentation lists them: a longer delay gives it more context for each word.
 */
const gradiumDelaysInFrames = Object.freeze([7, 8, 10, 12, 14, 16, 20, 24, 36, 48] as const);

/** The horizons, in seconds, at which Gradium reports the probability that the speaker stopped. */
const gradiumTurnHorizons = Object.freeze([0.5, 1, 2, 3] as const);

/** TypeSafe's Jev, by the alias that names its latest model. */
const typesafeModel = "jev-latest";

/** The one OpenAI Responses model Cascade runs on. */
const openaiModel = "gpt-5.4-mini-2026-03-17";

/** The reasoning efforts `gpt-5.4-mini` takes, `none` included. */
const openaiReasoningEfforts = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const);

/**
 * Gradium's text-to-speech voices Cascade offers, by the language each speaks: Everly English and
 * Manon French, each its language's voice in Gradium's catalog.
 */
const gradiumVoicesByLanguage = Object.freeze({
  en: Object.freeze(["Everly"] as const),
  fr: Object.freeze(["Manon"] as const),
});

const gradiumSpeechOutputVoices = Object.freeze([
  ...gradiumVoicesByLanguage.en,
  ...gradiumVoicesByLanguage.fr,
] as const);

export type GradiumVoice = (typeof gradiumSpeechOutputVoices)[number];

export const sonioxSpeechInputSettingsSchema = Schema.Struct({
  provider: Schema.Literal("soniox"),
  model: Schema.Literals(sonioxSpeechInputModels),
  endpointSensitivity: Schema.Finite.check(Schema.isBetween({ minimum: -1, maximum: 1 })),
  maxEndpointDelayMs: Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 3_000 })),
  endpointLatencyAdjustmentLevel: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
});

export type SonioxSpeechInputSettings = typeof sonioxSpeechInputSettingsSchema.Type;

export const gradiumSpeechInputSettingsSchema = Schema.Struct({
  provider: Schema.Literal("gradium"),
  model: Schema.Literal(gradiumModel),
  delayInFrames: Schema.Literals(gradiumDelaysInFrames),
  turnHorizon: Schema.Literals(gradiumTurnHorizons),
  turnThreshold: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  turnSteps: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
});

export type GradiumSpeechInputSettings = typeof gradiumSpeechInputSettingsSchema.Type;

export const cerebrasSettingsSchema = Schema.Struct({
  provider: Schema.Literal("cerebras"),
  model: Schema.Literal(cerebrasModel),
  reasoningEffort: Schema.Literals(cerebrasReasoningEfforts),
});

export type CerebrasSettings = typeof cerebrasSettingsSchema.Type;

export const openaiSettingsSchema = Schema.Struct({
  provider: Schema.Literal("openai"),
  model: Schema.Literal(openaiModel),
  reasoningEffort: Schema.Literals(openaiReasoningEfforts),
});

export type OpenaiSettings = typeof openaiSettingsSchema.Type;

/**
 * The one reasoning effort a decision model takes in v1: none, so that it answers within the
 * turn's wait. A later effort is an addition the schema can take without breaking a Start.
 */
const decisionReasoningEffort = "none";

export const cerebrasDecisionSettingsSchema = Schema.Struct({
  provider: Schema.Literal("cerebras"),
  model: Schema.Literal(cerebrasModel),
  reasoningEffort: Schema.Literal(decisionReasoningEffort),
});

export type CerebrasDecisionSettings = typeof cerebrasDecisionSettingsSchema.Type;

/** OpenAI's decision model: `gpt-5.4-mini` takes no `minimal`, which v1 does not offer anyway. */
export const openaiDecisionSettingsSchema = Schema.Struct({
  provider: Schema.Literal("openai"),
  model: Schema.Literal(openaiModel),
  reasoningEffort: Schema.Literal(decisionReasoningEffort),
});

export type OpenaiDecisionSettings = typeof openaiDecisionSettingsSchema.Type;

/**
 * TypeSafe's Jev as the decision model: its model and the probability at which an answer counts
 * as true. Jev takes no reasoning effort.
 */
export const typesafeDecisionModelSettingsSchema = Schema.Struct({
  provider: Schema.Literal("typesafe"),
  model: Schema.Literal(typesafeModel),
  threshold: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});

export type TypesafeDecisionSettings = typeof typesafeDecisionModelSettingsSchema.Type;

export const sonioxSpeechOutputSettingsSchema = Schema.Struct({
  provider: Schema.Literal("soniox"),
  model: Schema.Literal(sonioxSpeechOutputModel),
  voice: Schema.Literals(sonioxSpeechOutputVoices),
});

export type SonioxSpeechOutputSettings = typeof sonioxSpeechOutputSettingsSchema.Type;

export const gradiumSpeechOutputSettingsSchema = Schema.Struct({
  provider: Schema.Literal("gradium"),
  model: Schema.Literal(gradiumModel),
  voice: Schema.Literals(gradiumSpeechOutputVoices),
});

export type GradiumSpeechOutputSettings = typeof gradiumSpeechOutputSettingsSchema.Type;

/** Each part's settings on whichever of its providers the Start names in `provider`. */
const speechInputSettingsSchema = Schema.Union([
  sonioxSpeechInputSettingsSchema,
  gradiumSpeechInputSettingsSchema,
]);

export type SpeechInputSettings = typeof speechInputSettingsSchema.Type;

const languageModelSettingsSchema = Schema.Union([cerebrasSettingsSchema, openaiSettingsSchema]);

export type LanguageModelSettings = typeof languageModelSettingsSchema.Type;

const decisionModelSettingsSchema = Schema.Union([
  cerebrasDecisionSettingsSchema,
  openaiDecisionSettingsSchema,
  typesafeDecisionModelSettingsSchema,
]);

export type DecisionModelSettings = typeof decisionModelSettingsSchema.Type;

const speechOutputSettingsSchema = Schema.Union([
  sonioxSpeechOutputSettingsSchema,
  gradiumSpeechOutputSettingsSchema,
]);

export type SpeechOutputSettings = typeof speechOutputSettingsSchema.Type;

/**
 * The Start's whole settings for a conversation that does not observe: one group per part, each on
 * one of the part's providers.
 */
export const cascadeExecutionSettingsSchema = Schema.Struct({
  speechInput: speechInputSettingsSchema,
  languageModel: languageModelSettingsSchema,
  speechOutput: speechOutputSettingsSchema,
});

/**
 * The Start's whole settings for a conversation that observes: the same groups, and the decision
 * model's, in the parts' order.
 */
export const cascadeObservingSettingsSchema = Schema.Struct({
  speechInput: speechInputSettingsSchema,
  languageModel: languageModelSettingsSchema,
  decisionModel: decisionModelSettingsSchema,
  speechOutput: speechOutputSettingsSchema,
});

/** A Run's settings: the decision model's only when its conversation observes. */
export type CascadeExecutionSettings = typeof cascadeExecutionSettingsSchema.Type &
  Readonly<{ decisionModel?: DecisionModelSettings }>;

/**
 * A Run's prepared settings, as its Start stores them: every part's, the decision model's when its
 * conversation observes, and the providers' language. Runtime reads them back when it opens the
 * Run's providers. A change to their shape moves the stored Start's version
 * (`worker/runtime-core/host/storedState.ts`), whose test pins them.
 */
const cascadePreparedSettingsSchema = Schema.Struct({
  ...cascadeExecutionSettingsSchema.fields,
  decisionModel: Schema.optionalKey(cascadeObservingSettingsSchema.fields.decisionModel),
  language: Schema.NonEmptyString,
});

export type CascadePreparedSettings = typeof cascadePreparedSettingsSchema.Type;

const decodeStored = Schema.decodeUnknownSync(cascadePreparedSettingsSchema, {
  onExcessProperty: "error",
});

/** A Run's prepared settings as Runtime stored them. Settings it does not accept throw. */
export function decodeCascadePreparedSettings(value: unknown): CascadePreparedSettings {
  return decodeStored(value);
}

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

/**
 * Gradium speech-to-text's recommended settings, a starting point, from Gradium's documentation
 * (https://docs.gradium.ai/api-reference/endpoint/stt-websocket): its default delay of 10 frames,
 * and the turn rule it suggests, the 2 s horizon's probability above 0.5, here on 3 steps in a
 * row (240 ms), so that one step's estimate alone ends no turn. Gradium's model, not Runtime,
 * estimates whether the participant stopped; a caller tunes the rule to its participants.
 */
export const gradiumSpeechInputRecommended: GradiumSpeechInputSettings = Object.freeze({
  provider: "gradium",
  model: "default",
  delayInFrames: 10,
  turnHorizon: 2,
  turnThreshold: 0.5,
  turnSteps: 3,
});

/** OpenAI's recommended settings: no reasoning, so that the agent answers at once. */
export const openaiRecommended: OpenaiSettings = Object.freeze({
  provider: "openai",
  model: "gpt-5.4-mini-2026-03-17",
  reasoningEffort: "none",
});

/** Cerebras's recommended decision model: `qwen-3.8-27b`, with no reasoning. */
export const cerebrasDecisionRecommended: CerebrasDecisionSettings = Object.freeze({
  provider: "cerebras",
  model: "qwen-3.8-27b",
  reasoningEffort: "none",
});

/** OpenAI's recommended decision model: `gpt-5.4-mini`, with no reasoning. */
export const openaiDecisionRecommended: OpenaiDecisionSettings = Object.freeze({
  provider: "openai",
  model: "gpt-5.4-mini-2026-03-17",
  reasoningEffort: "none",
});

/**
 * TypeSafe's recommended decision model: Jev's latest, an answer counting as true from a
 * probability of 0.5, as likely true as not. A caller tunes the threshold to its questions.
 */
export const typesafeDecisionRecommended: TypesafeDecisionSettings = Object.freeze({
  provider: "typesafe",
  model: "jev-latest",
  threshold: 0.5,
});

/** Gradium text-to-speech's recommended settings: Everly, the English voice. */
export const gradiumSpeechOutputRecommended: GradiumSpeechOutputSettings = Object.freeze({
  provider: "gradium",
  model: "default",
  voice: "Everly",
});

/**
 * The Start's recommended settings: Soniox, Cerebras and Soniox, each part's first provider, at
 * the settings each recommends.
 */
export const cascadeRecommendedSettings: typeof cascadeExecutionSettingsSchema.Type = Object.freeze(
  {
    speechInput: sonioxSpeechInputRecommended,
    languageModel: cerebrasRecommended,
    speechOutput: sonioxSpeechOutputRecommended,
  },
);

/**
 * The recommended settings of a conversation that observes: the same, with Cerebras's decision
 * model, the first.
 */
export const cascadeObservingRecommendedSettings: typeof cascadeObservingSettingsSchema.Type =
  Object.freeze({
    speechInput: sonioxSpeechInputRecommended,
    languageModel: cerebrasRecommended,
    decisionModel: cerebrasDecisionRecommended,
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
 * The languages Gradium hears and speaks for a Run: English and French, as Gradium names them.
 * Each of its voices speaks one of them.
 */
export const gradiumSpeechInputLanguages: ProviderLanguages = Object.freeze({
  supported: Object.freeze(["en", "fr"]),
});

export const gradiumSpeechOutputLanguages: ProviderLanguages = Object.freeze({
  supported: Object.freeze(["en", "fr"]),
  voicesByLanguage: gradiumVoicesByLanguage,
});

/**
 * A start request's settings arrive as JSON, and are read from their JSON text: inherited fields
 * are not settings, and any field Cascade does not declare is refused, a decision model's included
 * when the conversation does not observe.
 */
const decodeRequested = Schema.decodeUnknownOption(
  Schema.fromJsonString(cascadeExecutionSettingsSchema),
  { onExcessProperty: "error" },
);

const decodeObserving = Schema.decodeUnknownOption(
  Schema.fromJsonString(cascadeObservingSettingsSchema),
  { onExcessProperty: "error" },
);

/**
 * The settings a Run uses: the request's, or `null` when it leaves a group or a setting out, names
 * a provider, a field or a value Cascade does not take. A conversation that observes needs the
 * decision model's group; any other refuses one.
 */
export function decodeCascadeExecutionSettings(
  requested: Schema.Json,
  observes: boolean,
): CascadeExecutionSettings | null {
  const text = JSON.stringify(requested);

  return Option.getOrNull(observes ? decodeObserving(text) : decodeRequested(text));
}

/**
 * The parts' providers and models, as the Run's summary names them, in the parts' order, such as
 * `soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · soniox/tts-rt-v2`,
 * `gradium/default · openai/gpt-5.4-mini-2026-03-17 · gradium/default`, or, with a decision model,
 * `soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · openai/gpt-5.4-mini-2026-03-17 · soniox/tts-rt-v2`.
 */
export function cascadeModelSummary(settings: CascadeExecutionSettings): string {
  return [
    settings.speechInput,
    settings.languageModel,
    ...(settings.decisionModel === undefined ? [] : [settings.decisionModel]),
    settings.speechOutput,
  ]
    .map(({ provider, model }) => `${provider}/${model}`)
    .join(" · ");
}
