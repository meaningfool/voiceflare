/**
 * Runtime's own sample provider-led inputs for its tests and the stack's, so that editing a Lab
 * preset changes no Runtime test. No model receives them: the tests run on controlled providers.
 */

/** A finish tool description that asks for the closing message before the call. */
export const defaultFinishToolDescription = `End the interview when the participant asks to stop, even if questions
remain, or after the final question and any needed follow-ups have
been answered.

IMPORTANT: Utter the closing message provided in the prompt verbatim (no addition or rephrasing), then call this
tool in the same response.

Do not ask another question or request confirmation.`;

/** A provider-led input without a farewell: the model says its own closing message. */
export function createProviderLedInput(
  instructions: string,
  finishToolDescription = defaultFinishToolDescription,
  durationMs = 300_000,
) {
  return {
    contract: "provider-led-input/v1" as const,
    instructions,
    finishToolDescription,
    durationMs,
  };
}

/** Instructions that leave the closing to the farewell, which no model generates. */
export const sampleFarewellInstructions = [
  "Conduct this participant feedback interview in English.",
  "Use this interview flow as the source of truth.",
  "Begin with the Warm-up and the first question together in one spoken turn.",
  "Warm-up — utter this first, verbatim:",
  "Welcome.",
  "Ask only these questions, exactly as written, in this order:",
  "1. What worked well at the event?",
  "After each participant answer, ask the next question in one spoken turn. Do not add commentary, follow-up questions, or requests for clarification.",
  "End the response after each question and wait for the participant's answer before continuing.",
  "Then call finish without saying goodbye: the closing is spoken separately.",
].join("\n");

/** A finish tool description that leaves the closing to the farewell. */
export const sampleFarewellFinishDescription = `End the interview when the participant asks to stop, even if questions
remain, or after the final question and any needed follow-ups have
been answered.

Call this tool without uttering a closing message. The configured farewell
will be spoken in a separate response.

Do not ask another question or request confirmation.`;

/** The farewell the sample input closes with. */
export const sampleFarewell = "Thank you. Goodbye.";

type Durations = Readonly<{ durationMs?: number; maximumClosingDurationMs?: number }>;

/** A provider-led input with a farewell, on the sample content. */
export function sampleFarewellInput(durations: Durations = {}) {
  return {
    contract: "provider-led-input/v1" as const,
    instructions: sampleFarewellInstructions,
    finishToolDescription: sampleFarewellFinishDescription,
    durationMs: durations.durationMs ?? 300_000,
    maximumClosingDurationMs: durations.maximumClosingDurationMs ?? 45_000,
    farewell: sampleFarewell,
  };
}
