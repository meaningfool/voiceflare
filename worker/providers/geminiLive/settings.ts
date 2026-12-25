/**
 * Gemini Live's execution settings, which a start request carries as opaque data: every one of
 * them, Lab's Gemini Live panel's or an application's. Gemini Live refuses a Start that leaves one
 * out, names a value it does not take or a field it does not declare, before provider work. Its
 * model is one, `gemini-4-live`, whose thinking stays pinned (`wire.ts`). Runtime's catalog
 * publishes the settings as their strict JSON Schema, with the settings Gemini Live recommends to
 * start from and the languages it supports.
 *
 * Piece: providers/geminiLive
 * Implements: none
 * I/O: none
 */
import { Option, Schema } from "effect";
import type { ProviderLanguages } from "../../shared/contracts/languages.ts";
import { geminiLiveModelName } from "./wire.ts";

/** Gemini Live's prebuilt voices a Run may speak with. */
const geminiLiveVoices = Object.freeze([
  "Aoede",
  "Charon",
  "Fenrir",
  "Kore",
  "Leda",
  "Orus",
  "Puck",
  "Zephyr",
] as const);

/** How readily Gemini's voice activity detection ends the participant's turn. */
const geminiLiveEndOfSpeechSensitivities = Object.freeze([
  "END_SENSITIVITY_LOW",
  "END_SENSITIVITY_HIGH",
] as const);

/** The silence, in ms, that ends the participant's turn: its bounds. */
const geminiLiveSilenceDurationBoundsMs = Object.freeze({ minimum: 300, maximum: 5_000 });

export const geminiLiveExecutionSettingsSchema = Schema.Struct({
  model: Schema.Literal(geminiLiveModelName),
  voice: Schema.Literals(geminiLiveVoices),
  endOfSpeechSensitivity: Schema.Literals(geminiLiveEndOfSpeechSensitivities),
  silenceDurationMs: Schema.Int.check(Schema.isBetween(geminiLiveSilenceDurationBoundsMs)),
});

export type GeminiLiveExecutionSettings = typeof geminiLiveExecutionSettingsSchema.Type;

/**
 * The settings Gemini Live recommends to start from: the voice Kore, and a patient voice activity
 * detection, with low end-of-speech sensitivity, which ends speech less often, and 2 s of silence
 * before Gemini commits the end of speech, so that a participant may pause to think. Gemini, not
 * Runtime, decides when the participant's turn ends; a caller tunes these settings to its
 * participants.
 */
export const geminiLiveRecommendedSettings: GeminiLiveExecutionSettings = Object.freeze({
  model: geminiLiveModelName,
  voice: "Kore",
  endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
  silenceDurationMs: 2_000,
});

/**
 * The languages Gemini Live speaks and hears: English and French, which it names `en-US` and
 * `fr-FR` (`geminiLiveLanguageCodes`). Every voice speaks both.
 */
export const geminiLiveLanguages: ProviderLanguages = Object.freeze({
  supported: Object.freeze(["en", "fr"]),
});

/** Gemini's language code for each language Gemini Live supports. */
export const geminiLiveLanguageCodes: Readonly<Record<string, string>> = Object.freeze({
  en: "en-US",
  fr: "fr-FR",
});

/**
 * A start request's settings arrive as JSON, and are read from their JSON text: inherited fields
 * are not settings, and any field Gemini Live does not declare is refused.
 */
const decodeRequested = Schema.decodeUnknownOption(
  Schema.fromJsonString(geminiLiveExecutionSettingsSchema),
  { onExcessProperty: "error" },
);

/**
 * The settings a Run uses: the request's, or `null` when it leaves one out, names a field Gemini
 * Live does not have or a value it does not take.
 */
export function decodeGeminiLiveExecutionSettings(
  requested: Schema.Json,
): GeminiLiveExecutionSettings | null {
  return Option.getOrNull(decodeRequested(JSON.stringify(requested)));
}

/**
 * A Run's prepared settings, as its Start stores them: the model, its voice, Gemini's language
 * code, any language tag Gemini names, and how Gemini takes the participant's turns. Runtime reads
 * them back when it opens Gemini's session. A change to their shape moves the stored Start's
 * version (`worker/runtime-core/host/storedState.ts`), whose test pins them.
 */
const geminiLiveSessionSettingsSchema = Schema.Struct({
  model: Schema.Literal(geminiLiveModelName),
  voiceName: Schema.String,
  languageCode: Schema.NonEmptyString,
  turns: Schema.Struct({
    activityHandling: Schema.Literals(["START_OF_ACTIVITY_INTERRUPTS", "NO_INTERRUPTION"]),
    endOfSpeechSensitivity: Schema.Literals(["END_SENSITIVITY_LOW", "END_SENSITIVITY_HIGH"]),
    silenceDurationMs: Schema.Int,
  }),
});

export type GeminiLiveSessionSettings = typeof geminiLiveSessionSettingsSchema.Type;

const decodeStored = Schema.decodeUnknownSync(geminiLiveSessionSettingsSchema, {
  onExcessProperty: "error",
});

/** A Run's prepared settings as Runtime stored them. Settings it does not accept throw. */
export function decodeGeminiLiveSessionSettings(value: unknown): GeminiLiveSessionSettings {
  return decodeStored(value);
}
