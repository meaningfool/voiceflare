/**
 * Ordered steps: the Runtime leads the conversation through the input's steps in order, one at a
 * time, and decides itself when each is done. Replies are gated: the model speaks only when this
 * design asks it to, with the active step's instructions and no tools, so no word written for one
 * step reaches the participant once the Run moved on. When a participant turn needs judgment, the
 * design asks the execution's decision model silently (`observe`) before anything is said. Every
 * text comes from the input: the Runtime adds no wording, so any language works.
 *
 * - The Run opens on the first step, and speaks its prompt. A step's prompt is delivered once an
 *   output of the step ends with its audio started, or is cut after its audio started with at
 *   least 500 ms heard and, when its speech gave word timings, words heard.
 * - On a participant turn with words, deterministic rules come first:
 *   - a step whose prompt was not delivered is asked again, without judging the turn, counting
 *     it, or moving on (`reask_unheard`);
 *   - on a step with no turn left after this one, its completion is never asked: the last step
 *     finishes the conversation with the farewell, another moves on to the next step and speaks,
 *     or, when the participant may stop early, the decision model is asked only whether they
 *     want to;
 *   - otherwise the decision model is asked whether the step is complete, and whether the
 *     participant wants to stop when they may.
 * - The answers to the observation awaited decide: wanting to stop finishes with the farewell;
 *   a complete step, or one that reached its turn limit, moves on, or finishes on the last step;
 *   otherwise the step stays, counts the turn and speaks. Answers to an observation no longer
 *   awaited change nothing.
 * - A turn without words never moves a step on or counts. When the participant spoke again while
 *   their turn was being judged, the observation was cancelled, and the next commit, words or
 *   none, judges the whole answer once. When the agent's last output was cut before its end and
 *   nothing is being said or judged, a turn without words has the step spoken again, so the
 *   conversation never stalls.
 * - The time limit closes the conversation with the farewell.
 *
 * Each turn decision goes with the step it is made in, for the Run to log: the step, the turn's
 * number on it, what decided it, the observed values and the outcome.
 *
 * Piece: designs/orderedSteps
 * Implements: none
 */
import {
  defaultMaximumClosingDurationMs,
  noTimers,
  propose,
  requestClose,
  type Decision,
  type Design,
  type DesignEvent,
  type Farewell,
  type Frozen,
  type ObservationAnswer,
  type ObservationQuestion,
  type ObservationQuestions,
  type ObservedValue,
} from "../api/design.ts";
import { orderedStepsInput, type OrderedStepsInput } from "./input.ts";

/** Where the conversation stands, in memory only. */
type OrderedStepsState = Readonly<{
  /** The active step's index. */
  step: number;
  /** The participant turns the active step counted. */
  turnsUsed: number;
  /** The active step's prompt was delivered. */
  delivered: boolean;
  /** An output this design asked for has neither ended nor been cut. */
  speaking: boolean;
  /** The agent's last output was cut before its end. */
  lastCut: boolean;
  /** The observation awaited, by its id; null when none is. */
  pending: string | null;
  /** How many observations this design asked for: the next is `observation-<n + 1>`. */
  observations: number;
}>;

type Input = Frozen<OrderedStepsInput>;

type Step = Input["steps"][number];

/** What this design answers an event with. */
type Answer = ReturnType<Design<OrderedStepsState, OrderedStepsInput>["on"]>;

/** How long an output must have played, at least, for a cut prompt to count as delivered. */
const deliveredAfterMs = 500;

/** The questions' names, as their answers come back under them. */
const stepComplete = "stepComplete";
const wantsToStop = "wantsToStop";

/** The closing's farewell: the input's sentence, or none when the input has no farewell. */
function farewellOf(input: Input): Farewell {
  return input.farewell === undefined
    ? { kind: "none" }
    : { kind: "sentence", text: input.farewell };
}

function activeStep(state: OrderedStepsState, input: Input): Step {
  const step = input.steps[state.step];

  if (step === undefined) throw new Error("no active step");

  return step;
}

function isLastStep(state: OrderedStepsState, input: Input): boolean {
  return state.step === input.steps.length - 1;
}

/** The descriptions of the step's questions, its own or the flow's; absent when neither has one. */
function descriptionsOf(step: Step, input: Input) {
  return {
    stepComplete: step.stepCompleteDescription ?? input.stepCompleteDescription,
    wantsToStop: step.wantsToStopDescription ?? input.wantsToStopDescription,
  };
}

/** Whether the turn numbered `turn` reached the step's limit: no turn is left after it. */
function atTurnLimit(step: Step, turn: number): boolean {
  const maxTurns = step.maxTurns ?? 1;

  return maxTurns !== "unbounded" && turn >= maxTurns;
}

const unchanged = (state: OrderedStepsState): Answer => ({ state, proposal: propose() });

/** The step speaks: its prompt again, or its next reply. */
function speaking(state: OrderedStepsState): OrderedStepsState {
  return { ...state, speaking: true, lastCut: false };
}

/** What an observation answered, as a decision records it. */
type Observations = NonNullable<Decision["observations"]>;

function decided(
  state: OrderedStepsState,
  input: Input,
  turn: number,
  outcome: Decision["outcome"],
  observations: Observations | null,
): Decision {
  const decision: Decision = {
    step: activeStep(state, input).id,
    turn,
    source: observations === null ? "deterministic" : "observation",
    outcome,
  };

  return observations === null ? decision : { ...decision, observations };
}

/** The conversation finishes: the closing, with the farewell. */
function finish(state: OrderedStepsState, input: Input, decision: Decision): Answer {
  return { state, proposal: requestClose(farewellOf(input)), decision };
}

/** The next step begins, its prompt not yet delivered, and speaks. */
function advance(state: OrderedStepsState, decision: Decision): Answer {
  return {
    state: speaking({ ...state, step: state.step + 1, turnsUsed: 0, delivered: false }),
    proposal: propose({ kind: "speak" }),
    decision,
  };
}

/** The step stays, counts the turn and speaks. */
function stay(state: OrderedStepsState, turn: number, decision: Decision): Answer {
  return {
    state: speaking({ ...state, turnsUsed: turn }),
    proposal: propose({ kind: "speak" }),
    decision,
  };
}

/** The active step's prompt is asked again: the turn is neither judged nor counted. */
function reask(state: OrderedStepsState, input: Input): Answer {
  return {
    state: speaking(state),
    proposal: propose({ kind: "speak" }),
    decision: decided(state, input, 0, "reask_unheard", null),
  };
}

/** The decision model is asked the questions, silently; the answer comes back by its id. */
function observe(state: OrderedStepsState, questions: ObservationQuestions): Answer {
  const observations = state.observations + 1;
  const observationId = `observation-${String(observations)}`;

  return {
    state: { ...state, pending: observationId, observations },
    proposal: propose({ kind: "observe", observationId, questions }),
  };
}

/** A participant turn with words, or an answer whose judging was cancelled: rules first. */
function judge(state: OrderedStepsState, input: Input): Answer {
  if (!state.delivered) return reask(state, input);
  const step = activeStep(state, input);
  const turn = state.turnsUsed + 1;
  const descriptions = descriptionsOf(step, input);

  if (atTurnLimit(step, turn)) {
    if (isLastStep(state, input))
      return finish(state, input, decided(state, input, turn, "finish", null));

    if (descriptions.wantsToStop === undefined)
      return advance(state, decided(state, input, turn, "advance", null));

    return observe(state, {
      [wantsToStop]: { kind: "boolean", description: descriptions.wantsToStop },
    });
  }

  // Turns are left after this one: the input requires the step's completion to be described.
  return observe(state, questionsOf(descriptions));
}

/** The questions a turn with turns left after it asks: completion, and stopping when allowed. */
function questionsOf(descriptions: ReturnType<typeof descriptionsOf>): ObservationQuestions {
  const questions: Record<string, ObservationQuestion> = {};

  if (descriptions.stepComplete !== undefined)
    questions[stepComplete] = { kind: "boolean", description: descriptions.stepComplete };

  if (descriptions.wantsToStop !== undefined)
    questions[wantsToStop] = { kind: "boolean", description: descriptions.wantsToStop };

  return questions;
}

/** A participant turn: with words, without, or one that resumed an answer being judged. */
function answered(state: OrderedStepsState, input: Input, text: string): Answer {
  // The participant spoke again while their answer was judged: the observation was cancelled, and
  // the whole answer is judged once, even when this commit holds no words.
  if (state.pending !== null) return judge({ ...state, pending: null }, input);

  if (text.trim() !== "") return judge(state, input);

  // A turn without words never counts; after a cut output, with nothing said or judged, the step
  // is spoken again so the conversation never stalls.
  if (!state.lastCut || state.speaking) return unchanged(state);

  if (!state.delivered) return reask(state, input);

  return {
    state: speaking(state),
    proposal: propose({ kind: "speak" }),
    decision: decided(state, input, state.turnsUsed, "stay", null),
  };
}

/** The answers to the observation awaited decide; any other observation's change nothing. */
function observed(
  state: OrderedStepsState,
  input: Input,
  event: Extract<DesignEvent, { kind: "observation_result" }>,
): Answer {
  if (event.observationId !== state.pending) return unchanged(state);
  const settled: OrderedStepsState = { ...state, pending: null };
  const step = activeStep(settled, input);
  const turn = settled.turnsUsed + 1;
  const complete = event.answers[stepComplete];
  const stopping = event.answers[wantsToStop];

  const observations: Observations = {
    ...(complete === undefined ? {} : { stepComplete: valueOf(complete) }),
    ...(stopping === undefined ? {} : { wantsToStop: valueOf(stopping) }),
  };

  if (stopping?.value === true)
    return finish(settled, input, decided(settled, input, turn, "finish", observations));

  if (complete?.value === true || atTurnLimit(step, turn))
    return isLastStep(settled, input)
      ? finish(settled, input, decided(settled, input, turn, "finish", observations))
      : advance(settled, decided(settled, input, turn, "advance", observations));

  return stay(settled, turn, decided(settled, input, turn, "stay", observations));
}

function valueOf(answer: ObservationAnswer): ObservedValue {
  return answer.probability === undefined
    ? { value: answer.value }
    : { value: answer.value, probability: answer.probability };
}

/**
 * An output ended: one of the active step whose audio started delivered its prompt. Either way
 * nothing is being said any more, and the last output was not cut.
 */
function ended(
  state: OrderedStepsState,
  input: Input,
  event: Extract<DesignEvent, { kind: "output_ended" }>,
): OrderedStepsState {
  const onStep = event.step === activeStep(state, input).id;

  return {
    ...state,
    delivered: state.delivered || (onStep && event.audioStarted),
    speaking: false,
    lastCut: false,
  };
}

/**
 * An output was cut: one of the active step delivered its prompt when its audio started and at
 * least 500 ms of it played, with words heard when its speech gave word timings. Either way
 * nothing is being said any more, and the last output was cut.
 */
function cut(
  state: OrderedStepsState,
  input: Input,
  event: Extract<DesignEvent, { kind: "output_delivery_cut" }>,
): OrderedStepsState {
  const onStep = event.step === activeStep(state, input).id;
  const heard =
    event.started &&
    event.heardMs >= deliveredAfterMs &&
    (!event.hasWordTimings || event.heardText.trim() !== "");

  return {
    ...state,
    delivered: state.delivered || (onStep && heard),
    speaking: false,
    lastCut: true,
  };
}

export const orderedStepsDesign: Design<OrderedStepsState, OrderedStepsInput> = {
  name: "ordered-steps",
  input: { version: "ordered-steps-input/v1", schema: orderedStepsInput },
  declarations: {
    timers: noTimers,
    timeLimitMs: (input) => input.durationMs,
    closingAllowanceMs: (input) =>
      input.maximumClosingDurationMs ?? defaultMaximumClosingDurationMs,
    replies: "gated",
    observe: true,
  },
  start: () => ({
    state: {
      step: 0,
      turnsUsed: 0,
      delivered: false,
      speaking: true,
      lastCut: false,
      pending: null,
      observations: 0,
    },
    opening: [{ kind: "speak" }],
  }),
  on: (state, event, input) => {
    switch (event.kind) {
      case "participant_text_final":
        return answered(state, input, event.text);
      case "observation_result":
        return observed(state, input, event);
      case "output_ended":
        return unchanged(ended(state, input, event));
      case "output_delivery_cut":
        return unchanged(cut(state, input, event));
      case "time_limit":
        return { state, proposal: requestClose(farewellOf(input)) };
      // The commit's words decide, with its text; no tool is offered, and no timer set.
      case "participant_turn_ended":
      case "output_started":
      case "tool_call":
      case "timer_fired":
        return unchanged(state);
    }
  },
  view: (state, input) => {
    const step = activeStep(state, input);

    return {
      stepLabel: step.id,
      instructions:
        input.instructions === undefined
          ? step.instructions
          : `${input.instructions}\n\n${step.instructions}`,
      tools: [],
    };
  },
};
