import { Schema } from "effect";

export const runtimeReasoningEffortValues = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const);

/**
 * Realtime's execution settings, which a start request carries as opaque data: Lab's Realtime
 * settings. Realtime refuses any other value before provider work; its decoder refuses any
 * other field.
 */
export const realtimeExecutionSettingsSchema = Schema.Struct({
  model: Schema.Literals(["gpt-realtime-2", "gpt-realtime-2.1"]),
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

interface ReasoningEffortGuard {
  (
    value: unknown,
  ): value is import("../../shared/contracts/runtimeStart.ts").RuntimeReasoningEffort;
}

export const isReasoningEffort: ReasoningEffortGuard = Schema.is(
  Schema.Literals(runtimeReasoningEffortValues),
);
