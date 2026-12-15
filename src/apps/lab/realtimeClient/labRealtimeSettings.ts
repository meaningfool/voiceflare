/**
 * Realtime's execution settings as Lab's Realtime panel holds them and its Start sends them, every
 * one named: their values are those Runtime's catalog offers (`executionPanels.tsx`), which
 * Runtime checks.
 */
export type LabRealtimeSettings = Readonly<{
  model: string;
  reasoningEffort: string;
  voice: string;
  speed: number;
  inputNoiseReduction: string;
  semanticVadEagerness: string;
  maxOutputTokens: number | "inf";
  truncation: string;
}>;
