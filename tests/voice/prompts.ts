// The suite's own instructions for the agent, test-only: each test types one into Lab's instructions
// field in place of Lab's saved prompt, and keeps Lab's `finish` description unless it closes with a
// farewell. They ask for fixed sentences so that what the agent says, and when, is
// predictable.

const preamble =
  "This is an automated test of a voice conversation. Speak English. Say only what is written here, word for word, and nothing else.";

/** About 90 words, half a minute of speech: what the agent is speaking when interrupted. */
export const shortPassage =
  "The conference took place in a bright hall near the river. Each morning began with coffee and a short welcome from the organizers. The first talks covered practical tools for planning projects, and the afternoon sessions focused on working well in small teams. Between the talks, people gathered around the tables to compare notes and share ideas. In the evening, a quiet walk along the water gave everyone time to reflect on the day. Most visitors said the schedule felt balanced and the rooms were easy to find.";

/**
 * About 230 words, well over a minute of speech: what the agent is still speaking when a
 * one-minute time limit is reached.
 */
export const longPassage = `${shortPassage} On the second day, the program turned to longer workshops. Small groups sat together with a facilitator and worked through a real problem from start to finish. Some groups drew diagrams on large sheets of paper, while others wrote short plans and tested them against each other. At lunch, the kitchen served soup, fresh bread and a choice of salads, and the queue moved quickly. In the afternoon, three speakers described how their teams had changed the way they hold meetings, and they answered questions for almost an hour. The final session asked every participant to write down one habit they wanted to keep and one they wanted to drop. Before leaving, many people exchanged contact details and promised to share what they tried in the following weeks. The organizers thanked the volunteers, collected the badges, and closed the doors just before six.`;

const question =
  'Begin with: "Welcome. What did you think of the talks?" Then wait for the answer.';

/** Finishing on its own with a farewell: Runtime then says the farewell. */
export const finishWithFarewellPrompt = `${preamble}

${question}

After the participant's answer, call finish at once, without saying anything. Do not ask anything else.`;

/** The `finish` tool's description for a run with a farewell: the model says no closing message. */
export const farewellFinishDescription = `Ends the conversation. Call it once the conversation is complete, or as soon as the participant asks to stop, even if questions remain.

Do not say a closing message or goodbye in the response that calls this tool. The farewell is spoken separately, after the call.

Do not ask another question or ask the participant to confirm.`;

/** The farewell a run with one closes with, which no model generates. */
export const suiteFarewell = "That's all for today. Thank you, and goodbye.";

/** A question the long answer answers, and no reply while it lasts. */
export const longAnswerPrompt = `${preamble}

Begin with: "Welcome. Please tell me about your day at the event." Then wait for the answer, however long it is.

After each answer, say only: "Thank you. Please go on."`;

/** The agent opens by reading `passage` aloud, in full, in one reply. */
export const passagePrompt = (passage: string) => `${preamble}

Begin by reading the passage below aloud, word for word and in full, in one response. Do not shorten, summarize or skip any of it. Then ask: "What did you think of it?" and wait.

After each answer, say only: "Thank you. Please go on."

Passage:
${passage}`;

/** A step's instructions: it says its sentence word for word, then waits. */
const stepSays = (sentence: string) =>
  `Say only: "${sentence}" Then wait for the answer. Say nothing else.`;

/** An `ordered-steps-input/v1` input, as a scenario writes one. */
type OrderedStepsInput = {
  contract: "ordered-steps-input/v1";
  instructions: string;
  durationMs: number;
  farewell: string;
  stepCompleteDescription: string;
  wantsToStopDescription?: string;
  steps: { id: string; instructions: string; maxTurns?: number | "unbounded" }[];
};

/**
 * A scenario's ordered steps: each step's id, its sentence and the keyword only its sentence says,
 * and the input that runs them.
 */
type OrderedStepsScenario = Readonly<{
  steps: readonly Readonly<{ id: string; sentence: string; keyword: string }>[];
  input: OrderedStepsInput;
}>;

/** Ordered steps' steps, by id, each with the one sentence it says and its keyword. */
const talks = {
  id: "talks",
  sentence: "Welcome. What did you think of the talks?",
  keyword: "talks",
};
const venue = { id: "venue", sentence: "Thank you. Was the venue easy to find?", keyword: "venue" };
const day = {
  id: "day",
  sentence: "Welcome. Please tell me about your day at the event.",
  keyword: "event",
};
const memory = {
  id: "memory",
  sentence: "Thank you. What will you remember most?",
  keyword: "remember",
};

/**
 * Ordered steps' progression: the talks, on which the decision model judges whether the answer
 * gave an opinion, for up to two turns, then the venue, whose one turn finishes the conversation
 * with the farewell. Each step's keyword, the talks or the venue, is in its sentence alone, so one
 * step's keyword in the other's outputs is a leak, while words any step may say, such as thanks,
 * are none.
 */
export const orderedStepsProgression: OrderedStepsScenario = {
  steps: [talks, venue],
  input: {
    contract: "ordered-steps-input/v1",
    instructions: preamble,
    durationMs: 180_000,
    farewell: suiteFarewell,
    stepCompleteDescription:
      "The participant answered the agent's last question with an opinion or a fact.",
    steps: [
      { id: talks.id, instructions: stepSays(talks.sentence), maxTurns: 2 },
      { id: venue.id, instructions: stepSays(venue.sentence) },
    ],
  },
};

/**
 * Ordered steps' early stop: the day at the event, a step with no turn limit that only a whole
 * account completes, which the participant interrupts by asking to stop; the next step is never
 * reached.
 */
export const orderedStepsEarlyStop: OrderedStepsScenario = {
  steps: [day, memory],
  input: {
    contract: "ordered-steps-input/v1",
    instructions: preamble,
    durationMs: 180_000,
    farewell: suiteFarewell,
    stepCompleteDescription:
      "The participant gave a full account of their whole day at the event, from morning to evening.",
    wantsToStopDescription: "The participant asks to stop, end or wrap up the interview.",
    steps: [
      { id: day.id, instructions: stepSays(day.sentence), maxTurns: "unbounded" },
      { id: memory.id, instructions: stepSays(memory.sentence) },
    ],
  },
};
