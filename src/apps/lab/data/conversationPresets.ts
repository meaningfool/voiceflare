import type { OrderedStepsInput } from "../../../../worker/shared/contracts/orderedStepsInput.ts";
import type { ProviderLedInput } from "../../../../worker/shared/contracts/providerLedInput.ts";
import { defaultFinishToolDescription, orderedStepsStarterTexts } from "../content/presets.ts";

/** A field the Conversation's input requires: present and not blank. */
function complete(text: string | undefined): text is string {
  return text !== undefined && text.trim().length > 0;
}

/**
 * The provider-led input, `provider-led-input/v1`: the instructions, the `finish` tool's
 * description, the duration and the closing's cap, and the farewell when it is not blank. A blank
 * farewell means none: the closing then speaks nothing of its own.
 */
function createProviderLedInput(
  instructions: string | undefined,
  finishToolDescription: string | undefined = defaultFinishToolDescription,
  durationMs = 300_000,
  maximumClosingDurationMs = 45_000,
  farewell?: string,
): ProviderLedInput {
  if (!complete(instructions)) throw new Error("blank_raw_instructions");

  if (!complete(finishToolDescription)) throw new Error("blank_finish_tool_description");
  const input: ProviderLedInput = {
    contract: "provider-led-input/v1",
    instructions,
    finishToolDescription,
    durationMs,
    maximumClosingDurationMs,
  };

  return complete(farewell) ? { ...input, farewell } : input;
}

/** The Lab settings a provider-led Conversation's input is built from. */
type LabInterviewInputFields = Readonly<{
  instructions?: string | undefined;
  finishToolDescription?: string | undefined;
  /** The closing's farewell; blank or absent, the closing speaks none. */
  farewell?: string | undefined;
  maximumClosingDurationMs?: number | undefined;
  /** The conversation's duration, before its closing. */
  maxDurationMs: number;
}>;

/**
 * An ordered-steps input as Lab builds it, `ordered-steps-input/v1`, with its steps in a list of
 * its own, which its Start sends as JSON.
 */
type LabOrderedStepsInput = Omit<OrderedStepsInput, "steps"> &
  Readonly<{ steps: OrderedStepsInput["steps"][number][] }>;

/** An input Lab's editors build, in one of the formats Runtime's catalog entries accept. */
export type LabInterviewInput = ProviderLedInput | LabOrderedStepsInput;

/**
 * The provider-led input builder, which a client that builds its Start's input from its config
 * uses: the Realtime client's, whose Start carries its builder's typed input.
 */
export type LabInterviewInputBuilder = Readonly<{
  /** The input format the builder makes, which the Conversation's catalog entries accept. */
  inputContract: ProviderLedInput["contract"];
  /** The Conversation's input; incomplete fields are refused with a clear error, never filled. */
  build(fields: LabInterviewInputFields): ProviderLedInput;
}>;

export const providerLedInputBuilder: LabInterviewInputBuilder = {
  inputContract: "provider-led-input/v1",
  build: (fields) =>
    createProviderLedInput(
      fields.instructions,
      fields.finishToolDescription,
      fields.maxDurationMs,
      fields.maximumClosingDurationMs,
      fields.farewell,
    ),
};

const labInterviewInputBuilders: ReadonlyMap<string, LabInterviewInputBuilder> = new Map([
  ["provider-led", providerLedInputBuilder],
]);

/** The selected Conversation's builder, or `undefined` when Lab has none for it. */
export function findLabInterviewInputBuilder(
  selection: { conversation: { id: string } } | undefined,
): LabInterviewInputBuilder | undefined {
  return selection === undefined
    ? undefined
    : labInterviewInputBuilders.get(selection.conversation.id);
}

// ---------------------------------------------------------------------------------------------
// Ordered steps

/** One step of Lab's ordered-steps form, as typed. */
export type LabOrderedStepDraft = Readonly<{
  /** The step's identity in the form, which keeps it as it moves: never shown, never sent. */
  key: number;
  id: string;
  instructions: string;
  /** The participant turns it takes at most, a whole number as typed; unused when unbounded. */
  maxTurns: string;
  unbounded: boolean;
  /** The step's own descriptions; blank, the flow's apply. */
  stepCompleteDescription: string;
  wantsToStopDescription: string;
}>;

/**
 * Lab's ordered-steps form, as typed: the texts shared by the flow, the farewell and the
 * closing's cap, and the steps in order. A blank optional text, or a blank closing duration,
 * means none.
 */
export type LabOrderedStepsDraft = Readonly<{
  instructions: string;
  stepCompleteDescription: string;
  wantsToStopDescription: string;
  farewell: string;
  /** The closing's maximum duration in whole seconds, as typed; blank leaves Runtime's 45 s. */
  maximumClosingDuration: string;
  steps: readonly LabOrderedStepDraft[];
}>;

/** A starter step, on its own key, with no description of its own. */
const starterStep = (key: number, id: string, instructions: string, maxTurns: string) => ({
  key,
  id,
  instructions,
  maxTurns,
  unbounded: false,
  stepCompleteDescription: "",
  wantsToStopDescription: "",
});

/**
 * The ordered-steps form's starter: the everyday tool interview, step by step, its opening in one
 * turn and each question in up to two.
 */
export const orderedStepsStarterDraft: LabOrderedStepsDraft = {
  instructions: orderedStepsStarterTexts.instructions,
  stepCompleteDescription: orderedStepsStarterTexts.stepCompleteDescription,
  wantsToStopDescription: orderedStepsStarterTexts.wantsToStopDescription,
  farewell: orderedStepsStarterTexts.farewell,
  maximumClosingDuration: "",
  steps: [
    starterStep(1, "opening", orderedStepsStarterTexts.steps.opening, "1"),
    starterStep(2, "recent_use", orderedStepsStarterTexts.steps.recentUse, "2"),
    starterStep(3, "friction", orderedStepsStarterTexts.steps.friction, "2"),
    starterStep(4, "value", orderedStepsStarterTexts.steps.value, "2"),
  ],
};

/** A blank step, added to the form with a key no other step has. */
export function blankOrderedStep(steps: readonly LabOrderedStepDraft[]): LabOrderedStepDraft {
  return starterStep(Math.max(0, ...steps.map(({ key }) => key)) + 1, "", "", "1");
}

/**
 * What keeps the form from making a valid `ordered-steps-input/v1` input, as Runtime's check
 * refuses it: the problem, and the step it is about (from 1), if any.
 */
export type OrderedStepsProblem = Readonly<{
  code:
    | "invalid_duration"
    | "invalid_closing_duration"
    | "no_steps"
    | "blank_step_id"
    | "untrimmed_step_id"
    | "reserved_step_id"
    | "duplicate_step_id"
    | "blank_step_instructions"
    | "invalid_max_turns"
    | "step_complete_description_required";
  step?: number;
}>;

/** Refused input: the problem, and its code as the error's message. */
class OrderedStepsInputRefused extends Error {
  readonly problem: OrderedStepsProblem;

  constructor(problem: OrderedStepsProblem) {
    super(problem.code);
    this.name = "OrderedStepsInputRefused";
    this.problem = problem;
  }
}

/** The label the closing's outputs are filed under, which no step may take. */
const closingLabel = "closing";

/** The longest closing the form offers, as provider-led's does: an hour. */
const maximumClosingSeconds = 3600;

/** Refuses the form for its first problem. */
function refuse(code: OrderedStepsProblem["code"], step?: number): never {
  throw new OrderedStepsInputRefused(step === undefined ? { code } : { code, step });
}

/** A whole number typed as digits alone, or `null`. */
function wholeNumber(typed: string): number | null {
  if (!/^\d+$/u.test(typed)) return null;
  const value = Number(typed);

  return Number.isSafeInteger(value) ? value : null;
}

/** The closing's cap the form names, in ms: none when blank, else whole seconds up to an hour. */
function closingDurationMs(typed: string): number | undefined {
  if (!complete(typed)) return undefined;
  const seconds = wholeNumber(typed.trim());

  if (seconds === null || seconds < 1 || seconds > maximumClosingSeconds)
    return refuse("invalid_closing_duration");

  return seconds * 1000;
}

/** The input's step the form's `step`th makes, given the ids of the steps before it. */
function orderedStep(
  typed: LabOrderedStepDraft,
  step: number,
  ids: ReadonlySet<string>,
  flowStepComplete: string | undefined,
): OrderedStepsInput["steps"][number] {
  const { id, instructions } = typed;

  if (id.trim().length === 0) refuse("blank_step_id", step);

  if (id.trim() !== id) refuse("untrimmed_step_id", step);

  if (id === closingLabel) refuse("reserved_step_id", step);

  if (ids.has(id)) refuse("duplicate_step_id", step);

  if (!complete(instructions)) refuse("blank_step_instructions", step);
  const maxTurns = typed.unbounded ? "unbounded" : wholeNumber(typed.maxTurns.trim());

  if (maxTurns === null || maxTurns === 0) return refuse("invalid_max_turns", step);
  const stepCompleteDescription = complete(typed.stepCompleteDescription)
    ? typed.stepCompleteDescription
    : undefined;
  const { wantsToStopDescription } = typed;

  if (
    (maxTurns === "unbounded" || maxTurns > 1) &&
    (stepCompleteDescription ?? flowStepComplete) === undefined
  )
    refuse("step_complete_description_required", step);

  return {
    id,
    instructions,
    maxTurns,
    ...(stepCompleteDescription === undefined ? {} : { stepCompleteDescription }),
    ...(complete(wantsToStopDescription) ? { wantsToStopDescription } : {}),
  };
}

/**
 * What the form gives the input besides its contract and duration: its texts as typed, blank
 * optional ones as none, and each step with its turns. A form Runtime's check would refuse is
 * refused with its first problem.
 */
function orderedStepsFlow(
  draft: LabOrderedStepsDraft,
): Omit<LabOrderedStepsInput, "contract" | "durationMs"> {
  const maximumClosingDurationMs = closingDurationMs(draft.maximumClosingDuration);

  if (draft.steps.length === 0) refuse("no_steps");
  const { instructions, farewell, stepCompleteDescription, wantsToStopDescription } = draft;
  const flowStepComplete = complete(stepCompleteDescription) ? stepCompleteDescription : undefined;
  const ids = new Set<string>();
  const steps = draft.steps.map((typed, index) => {
    const step = orderedStep(typed, index + 1, ids, flowStepComplete);
    ids.add(step.id);

    return step;
  });

  return {
    ...(complete(instructions) ? { instructions } : {}),
    ...(complete(farewell) ? { farewell } : {}),
    ...(maximumClosingDurationMs === undefined ? {} : { maximumClosingDurationMs }),
    ...(flowStepComplete === undefined ? {} : { stepCompleteDescription: flowStepComplete }),
    ...(complete(wantsToStopDescription) ? { wantsToStopDescription } : {}),
    steps,
  };
}

/** The form's first problem, as Runtime's check would refuse its input for it; none when valid. */
export function orderedStepsProblem(draft: LabOrderedStepsDraft): OrderedStepsProblem | null {
  try {
    orderedStepsFlow(draft);

    return null;
  } catch (error) {
    if (error instanceof OrderedStepsInputRefused) return error.problem;
    throw error;
  }
}

/**
 * The `ordered-steps-input/v1` input the form makes for a conversation of this duration. A form
 * Runtime's check would refuse is refused here, with its first problem, before any Start.
 */
export function buildOrderedStepsInput(
  draft: LabOrderedStepsDraft,
  durationMs: number,
): LabOrderedStepsInput {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) refuse("invalid_duration");

  return { contract: "ordered-steps-input/v1", durationMs, ...orderedStepsFlow(draft) };
}
