/**
 * What Gemini Live reports and needs, as its execution declares it: its credential, the usage
 * entries a Run can report, and its result warnings.
 *
 * Gemini accounts for each model turn once, with the turn's end: the context the turn read
 * (`promptTokenCount`, by modality), what it said (`responseTokenCount`, by modality) and what it
 * thought. The context is that one generation's, which grows each turn: each turn's input is what
 * Gemini bills for that turn, not an addition to a running total.
 *
 * Piece: providers/geminiLive
 * Implements: none
 */
import type {
  RuntimeUsageObservation,
  UsageDeclaration,
} from "../../shared/contracts/runtimeTerminalResult.ts";
import type { GeminiUsage } from "./wire.ts";

/** The credential Gemini's Live API needs: a Google AI Studio key, on its paid tier. */
export const geminiLiveCredentials = ["GEMINI_API_KEY"] as const;

/** The provider usage entries name. */
const provider = "google";

/** The model usage entries name. */
const geminiLiveUsageModel = "gemini-4-live";

const measures = [
  "context_input_text",
  "context_input_audio",
  "output_text",
  "output_audio",
  "thoughts",
] as const;

type Measure = (typeof measures)[number];

/** What Gemini Live reports: its tokens of each model turn, by kind. */
export const geminiLiveUsageDeclarations: readonly UsageDeclaration[] = Object.freeze(
  measures.map((measure) => ({
    componentRole: "speech_to_speech",
    provider,
    measure,
    unit: "token" as const,
  })),
);

/**
 * Gemini Live's result warnings: speech after Ending closed input may leave the final answer
 * incomplete.
 */
export const geminiLiveResultWarnings = Object.freeze(["final_input_may_be_incomplete"] as const);

/** A turn's usage as usage entries; none when Gemini gave no account. */
export function geminiTurnUsage(usage: GeminiUsage): readonly RuntimeUsageObservation[] {
  const byModality = (
    details: GeminiUsage["promptTokensDetails"],
    modality: "TEXT" | "AUDIO",
  ): number =>
    (details ?? [])
      .filter((detail) => detail.modality === modality)
      .reduce((sum, detail) => sum + (detail.tokenCount ?? 0), 0);

  const quantities: Readonly<Record<Measure, number>> = {
    context_input_text: byModality(usage.promptTokensDetails, "TEXT"),
    context_input_audio: byModality(usage.promptTokensDetails, "AUDIO"),
    output_text: byModality(usage.responseTokensDetails, "TEXT"),
    output_audio: byModality(usage.responseTokensDetails, "AUDIO"),
    thoughts: usage.thoughtsTokenCount ?? 0,
  };

  return measures
    .filter((measure) => quantities[measure] > 0)
    .map((measure) => ({
      componentRole: "speech_to_speech",
      provider,
      model: geminiLiveUsageModel,
      measure,
      unit: "token" as const,
      quantity: quantities[measure],
    }));
}

/** The tokens a turn said, text and audio together; null without an account. */
export function geminiOutputTokens(usage: GeminiUsage | null): number | null {
  return usage?.responseTokenCount ?? null;
}
