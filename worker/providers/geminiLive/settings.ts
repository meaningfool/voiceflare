/**
 * Gemini Live's execution settings, which a start request carries as opaque data: Lab's Gemini Live
 * settings. Each one is optional, and one the request leaves out takes Gemini Live's default; a
 * request with none takes them all. Gemini Live refuses any other value before provider work; its
 * decoder refuses any other field. The model and its thinking level stay pinned (`wire.ts`).
 *
 * Piece: providers/geminiLive
 * Implements: none
 * I/O: none
 */
import { Option, Schema } from "effect";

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

const settingsFields = {
  voice: Schema.Literals(geminiLiveVoices),
  endOfSpeechSensitivity: Schema.Literals(geminiLiveEndOfSpeechSensitivities),
  silenceDurationMs: Schema.Int.check(Schema.isBetween(geminiLiveSilenceDurationBoundsMs)),
};

/** The settings as a Run uses them, every one resolved. */
const GeminiLiveExecutionSettings = Schema.Struct(settingsFields);

export type GeminiLiveExecutionSettings = typeof GeminiLiveExecutionSettings.Type;

/** The settings a start request may name, each optional. */
const RequestedSettings = Schema.Struct({
  voice: Schema.optionalKey(settingsFields.voice),
  endOfSpeechSensitivity: Schema.optionalKey(settingsFields.endOfSpeechSensitivity),
  silenceDurationMs: Schema.optionalKey(settingsFields.silenceDurationMs),
});

/**
 * Gemini Live's defaults: the voice Kore, and voice activity detection with low end-of-speech
 * sensitivity and 2 s of silence, so that a 1.5 s hesitation does not end a turn, as the live
 * voice suite checks.
 */
const defaultGeminiLiveExecutionSettings: GeminiLiveExecutionSettings = Object.freeze({
  voice: "Kore",
  endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
  silenceDurationMs: 2_000,
});

/**
 * A start request's settings arrive as JSON, and are read from their JSON text: inherited fields
 * are not settings, and any field Gemini Live does not declare is refused.
 */
const decodeRequested = Schema.decodeUnknownOption(Schema.fromJsonString(RequestedSettings), {
  onExcessProperty: "error",
});

/**
 * The settings a Run uses: the request's, each it leaves out at its default, or `null` when the
 * request names a field Gemini Live does not have or a value it does not take.
 */
export function resolveGeminiLiveExecutionSettings(
  requested: Schema.Json | undefined,
): GeminiLiveExecutionSettings | null {
  if (requested === undefined) return defaultGeminiLiveExecutionSettings;

  return Option.match(decodeRequested(JSON.stringify(requested)), {
    onNone: () => null,
    onSome: (named) => ({ ...defaultGeminiLiveExecutionSettings, ...named }),
  });
}
