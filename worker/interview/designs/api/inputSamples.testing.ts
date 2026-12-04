/**
 * Test support: one complete interview input per input format, keyed by the format a catalog
 * entry declares as its `inputContract`, as package 7's tests kept them
 * (`worker/runtime/testing/conversationInputSamples.ts` until #1080). This is the Runtime's own
 * test content, not Lab's presets: it only has to be a valid input of its format, and no model
 * receives it.
 *
 * Piece: designs/api (test support)
 * Implements: none
 * Plan: ../../../../docs/plans/runtime-target-design.md#the-design-api
 */
import type { InterviewExecution } from "../../../shared/contracts/runtimeStart.ts";

export const conversationInputSamples: Readonly<Record<string, InterviewExecution["agentInput"]>> =
  Object.freeze({
    "original-interview-input/v1": {
      contract: "original-interview-input/v1",
      interviewingDurationMs: 60_000,
      interviewing: {
        instructions: { kind: "literal", text: "Sample interviewing instructions." },
        toolDescriptions: { finish_interview: "Sample finish description." },
      },
    },
    "goodbye-interview-input/v1": {
      contract: "goodbye-interview-input/v1",
      interviewingDurationMs: 60_000,
      maximumClosingDurationMs: 45_000,
      interviewing: {
        instructions: { kind: "literal", text: "Sample interviewing instructions." },
        toolDescriptions: { finish_interview: "Sample finish description." },
      },
      goodbye: { closingSentence: "Thank you. Goodbye." },
    },
    "questions-interview-input/v1": {
      contract: "questions-interview-input/v1",
      interviewingDurationMs: 60_000,
      maximumClosingDurationMs: 45_000,
      questions: [
        {
          instructions: { kind: "literal", text: "Sample first question instructions." },
          toolDescriptions: {
            next_question: "Sample next question description.",
            finish_interview: "Sample finish description.",
          },
        },
        {
          instructions: { kind: "literal", text: "Sample second question instructions." },
          toolDescriptions: {
            next_question: "Sample next question description.",
            finish_interview: "Sample finish description.",
          },
        },
      ],
      goodbye: { closingSentence: "Thank you. Goodbye." },
    },
  });

/** One of package 7's input samples, by its contract. */
export function sample(contract: string): InterviewExecution["agentInput"] {
  const found = conversationInputSamples[contract];

  if (found === undefined) throw new Error(`no sample for ${contract}`);

  return found;
}

/** One of package 7's input samples, by its contract, with its closing's maximum duration set. */
export function sampleWithClosingCap(
  contract: string,
  maximumClosingDurationMs: number,
): InterviewExecution["agentInput"] {
  const found = sample(contract);

  if (typeof found !== "object" || found === null || Array.isArray(found))
    throw new Error(`the sample for ${contract} is not an object`);

  return { ...found, maximumClosingDurationMs };
}
