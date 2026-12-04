/**
 * Runtime's own sample interview content for its Goodbye tests, so that editing a Lab preset
 * changes no Runtime test. No model receives it: the tests run on controlled providers. The text
 * was taken from Lab's presets as they were when Runtime's tests stopped reading them; the two
 * may now differ.
 */

export const sampleGoodbyeInterviewInstructions = [
  "Conduct this participant feedback interview in English.",
  "Use this interview flow as the source of truth.",
  "Begin with the Warm-up and the first question together in one spoken turn.",
  "Warm-up — utter this first, verbatim:",
  "Welcome.",
  "Ask only these questions, exactly as written, in this order:",
  "1. What worked well at the event?",
  "After each participant answer, ask the next question in one spoken turn. Do not add commentary, follow-up questions, or requests for clarification.",
  "End the response after each question and wait for the participant's answer before continuing.",
  "Closing message for the dedicated closing response — do not utter this before calling finish_interview:",
  "Thank you. Goodbye.",
].join("\n");

export const sampleFinishDescription = `End the interview when the participant asks to stop, even if questions
remain, or after the final question and any needed follow-ups have
been answered.

Call this tool without uttering the closing message. The configured closing
message will be requested in a separate response.

Do not ask another question or request confirmation.`;

/** The closing sentence Goodbye says. */
export const sampleClosingSentence = "Thank you. Goodbye.";

type Durations = Readonly<{ interviewingDurationMs?: number; maximumClosingDurationMs?: number }>;

/** A Goodbye interview input on the sample content. */
export function sampleGoodbyeInput(durations: Durations = {}) {
  return {
    contract: "goodbye-interview-input/v1" as const,
    interviewingDurationMs: durations.interviewingDurationMs ?? 300_000,
    maximumClosingDurationMs: durations.maximumClosingDurationMs ?? 45_000,
    interviewing: {
      instructions: { kind: "literal" as const, text: sampleGoodbyeInterviewInstructions },
      toolDescriptions: { finish_interview: sampleFinishDescription },
    },
    goodbye: { closingSentence: sampleClosingSentence },
  };
}
