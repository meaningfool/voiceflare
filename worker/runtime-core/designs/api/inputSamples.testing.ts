/**
 * Test support: one complete input per input format, keyed by the format a catalog entry declares
 * as its `inputContract`, the provider-led input with and without a farewell, and an ordered-steps
 * input. This is the Runtime's own test content, not Lab's presets: it only has to be a valid input
 * of its format, and no model receives it.
 *
 * Piece: designs/api (test support)
 * Implements: none
 */
import type { RuntimeStartExecution } from "../../../shared/contracts/runtimeStart.ts";

type Json = RuntimeStartExecution["agentInput"];

/** The farewell the sample with a farewell closes with. */
export const sampleFarewell = "Thank you. Goodbye.";

/** A provider-led input without a farewell: its closing speaks nothing of its own. */
export const withoutFarewell = Object.freeze({
  contract: "provider-led-input/v1",
  instructions: "Sample instructions.",
  finishToolDescription: "Sample finish description.",
  durationMs: 60_000,
});

/** A provider-led input with a farewell, which its closing speaks word for word. */
export const withFarewell = Object.freeze({
  contract: "provider-led-input/v1",
  instructions: "Sample instructions.",
  finishToolDescription: "Sample finish description.",
  durationMs: 60_000,
  farewell: sampleFarewell,
});

/**
 * An ordered-steps input: shared instructions, a farewell, both questions described for the
 * flow, and three steps: one turn, two turns, and unbounded.
 */
export const orderedSteps = Object.freeze({
  contract: "ordered-steps-input/v1",
  instructions: "Sample shared instructions.",
  durationMs: 60_000,
  farewell: sampleFarewell,
  stepCompleteDescription: "Sample step complete description.",
  wantsToStopDescription: "Sample wants to stop description.",
  steps: [
    { id: "intro", instructions: "Sample intro instructions." },
    { id: "topic", instructions: "Sample topic instructions.", maxTurns: 2 },
    { id: "open", instructions: "Sample open instructions.", maxTurns: "unbounded" },
  ],
});

export const conversationInputSamples: Readonly<Record<string, Json>> = Object.freeze({
  "provider-led-input/v1": withoutFarewell,
  "ordered-steps-input/v1": orderedSteps,
});

/** A sample input with its closing's maximum duration set. */
export function withClosingCap(input: Json, maximumClosingDurationMs: number): Json {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error("the sample is not an object");

  return { ...input, maximumClosingDurationMs };
}
