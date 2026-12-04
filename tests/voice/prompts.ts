// The suite's own interview instructions, test-only: each test types one into Lab's instructions
// field in place of Lab's saved prompt, and keeps Lab's `finish` description unless it closes with a
// farewell. They ask for fixed sentences so that what the interviewer says, and when, is
// predictable.

const preamble =
  "This is an automated test of a voice interview. Speak English. Say only what is written here, word for word, and nothing else.";

/** About 90 words, half a minute of speech: what the interviewer is speaking when interrupted. */
export const shortPassage =
  "The conference took place in a bright hall near the river. Each morning began with coffee and a short welcome from the organizers. The first talks covered practical tools for planning projects, and the afternoon sessions focused on working well in small teams. Between the talks, people gathered around the tables to compare notes and share ideas. In the evening, a quiet walk along the water gave everyone time to reflect on the day. Most visitors said the schedule felt balanced and the rooms were easy to find.";

/**
 * About 230 words, well over a minute of speech: what the interviewer is still speaking when a
 * one-minute time limit is reached.
 */
export const longPassage = `${shortPassage} On the second day, the program turned to longer workshops. Small groups sat together with a facilitator and worked through a real problem from start to finish. Some groups drew diagrams on large sheets of paper, while others wrote short plans and tested them against each other. At lunch, the kitchen served soup, fresh bread and a choice of salads, and the queue moved quickly. In the afternoon, three speakers described how their teams had changed the way they hold meetings, and they answered questions for almost an hour. The final session asked every participant to write down one habit they wanted to keep and one they wanted to drop. Before leaving, many people exchanged contact details and promised to share what they tried in the following weeks. The organizers thanked the volunteers, collected the badges, and closed the doors just before six.`;

const question =
  'Begin with: "Welcome. What did you think of the talks?" Then wait for the answer.';

/** Finishing on its own without a farewell: the closing message is the model's, in its last reply. */
export const finishWithoutFarewellPrompt = `${preamble}

${question}

After the participant's answer, say the closing message "Thank you. Goodbye." and call finish in the same response. Do not ask anything else.`;

/** Finishing on its own with a farewell: Runtime then says the farewell. */
export const finishWithFarewellPrompt = `${preamble}

${question}

After the participant's answer, call finish at once, without saying anything. Do not ask anything else.`;

/** The `finish` tool's description for a run with a farewell: the model says no closing message. */
export const farewellFinishDescription = `Ends the interview. Call it once the interview is complete, or as soon as the participant asks to stop, even if questions remain.

Do not say a closing message or goodbye in the response that calls this tool. The farewell is spoken separately, after the call.

Do not ask another question or ask the participant to confirm.`;

/** The farewell a run with one closes with, which no model generates. */
export const suiteFarewell = "That's all for today. Thank you, and goodbye.";

/** A question the long answer answers, and no reply while it lasts. */
export const longAnswerPrompt = `${preamble}

Begin with: "Welcome. Please tell me about your day at the event." Then wait for the answer, however long it is.

After each answer, say only: "Thank you. Please go on."`;

/** The interviewer opens by reading `passage` aloud, in full, in one reply. */
export const passagePrompt = (passage: string) => `${preamble}

Begin by reading the passage below aloud, word for word and in full, in one response. Do not shorten, summarize or skip any of it. Then ask: "What did you think of it?" and wait.

After each answer, say only: "Thank you. Please go on."

Passage:
${passage}`;
