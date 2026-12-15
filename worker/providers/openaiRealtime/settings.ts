/**
 * Realtime's execution settings, which a start request carries as opaque data: every one of them,
 * Lab's Realtime panel's or an application's. Realtime refuses a Start that leaves one out, names
 * a value it does not take or a field it does not declare, before provider work. Runtime's catalog
 * publishes them as their strict JSON Schema, with the settings Realtime recommends to start from
 * and the languages it supports.
 *
 * Piece: providers/openaiRealtime
 * Implements: none
 * I/O: none
 */
import { Option, Schema } from "effect";
import type { ProviderLanguages } from "../../shared/contracts/languages.ts";

/**
 * The reasoning efforts Realtime's models take. `none` asks for no reasoning: the session then
 * names no effort.
 */
export const realtimeReasoningEfforts = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const);

export const realtimeExecutionSettingsSchema = Schema.Struct({
  model: Schema.Literals(["gpt-realtime-2", "gpt-realtime-2.1"]),
  reasoningEffort: Schema.Literals(realtimeReasoningEfforts),
  voice: Schema.Literals([
    "alloy",
    "ash",
    "ballad",
    "coral",
    "echo",
    "sage",
    "shimmer",
    "verse",
    "marin",
    "cedar",
  ]),
  speed: Schema.Finite.check(Schema.isBetween({ minimum: 0.25, maximum: 1.5 })),
  inputNoiseReduction: Schema.Literals(["off", "near_field", "far_field"]),
  semanticVadEagerness: Schema.Literals(["low", "medium", "high"]),
  maxOutputTokens: Schema.Union([
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 })),
    Schema.Literal("inf"),
  ]),
  truncation: Schema.Literals(["auto", "disabled"]),
});

export type RealtimeExecutionSettings = typeof realtimeExecutionSettingsSchema.Type;

/**
 * The settings Realtime recommends to start from: its latest model with low reasoning, the voice
 * marin at normal speed, far-field noise reduction, semantic voice activity detection of low
 * eagerness, 700 output tokens per reply and automatic truncation.
 */
export const realtimeRecommendedSettings: RealtimeExecutionSettings = Object.freeze({
  model: "gpt-realtime-2.1",
  reasoningEffort: "low",
  voice: "marin",
  speed: 1,
  inputNoiseReduction: "far_field",
  semanticVadEagerness: "low",
  maxOutputTokens: 700,
  truncation: "auto",
});

/**
 * The languages Realtime's transcription of the participant is asked for: English and French,
 * as OpenAI names them. Every voice speaks both.
 */
export const realtimeLanguages: ProviderLanguages = Object.freeze({
  supported: Object.freeze(["en", "fr"]),
});

/**
 * A start request's execution settings arrive as JSON, and are read from their JSON text:
 * inherited fields are not settings, and any field Realtime does not declare is refused.
 */
const decodeRequested = Schema.decodeUnknownOption(
  Schema.fromJsonString(realtimeExecutionSettingsSchema),
  { onExcessProperty: "error" },
);

/**
 * The settings a Run uses: the request's, or `null` when it leaves one out, names a field
 * Realtime does not have or a value it does not take.
 */
export function decodeRealtimeExecutionSettings(
  requested: Schema.Json,
): RealtimeExecutionSettings | null {
  return Option.getOrNull(decodeRequested(JSON.stringify(requested)));
}
