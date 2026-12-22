/**
 * The `ordered-steps-input/v1` contract, strict: a conversation as a non-empty list of steps run
 * in order, each with its own instructions, and what the Runtime needs to judge when a step is
 * done and when the participant wants to stop. Every text is the caller's; the Runtime inserts no
 * wording of its own.
 *
 * - `instructions`: optional shared instructions, put ahead of each step's, joined with a blank
 *   line.
 * - `durationMs`: the conversation's time limit, a positive whole number of milliseconds.
 * - `farewell`: the closing's exact sentence; none is spoken without one.
 * - `maximumClosingDurationMs`: the closing's cap, 45 s without one.
 * - `stepCompleteDescription` and `wantsToStopDescription`: flow-level descriptions of the two
 *   questions the decision model may be asked, whether the step is complete and whether the
 *   participant wants to stop; a step's own overrides them. Without a `wantsToStopDescription` at
 *   either level, the participant cannot stop the conversation early on that step.
 * - `steps`: each with an `id`, trimmed, non-empty, unique and never `closing` (the closing's own
 *   label), its non-blank `instructions`, and `maxTurns`, the participant turns it takes at most:
 *   a positive whole number, `1` when absent, or `unbounded`. A step that may take more than one
 *   turn needs a `stepCompleteDescription`, its own or the flow's, to know when it is done.
 *
 * Every text is non-blank, every number a positive safe integer, and no other field is allowed.
 *
 * Piece: designs/orderedSteps
 * Implements: none
 */
import { Schema } from "../api/design.ts";

const text = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));

/** The label the closing's outputs are filed under, which no step may take. */
const closingLabel = "closing";

const stepId = Schema.String.check(
  Schema.makeFilter((value) => (value.length > 0 && value.trim() === value) || "untrimmed_id"),
  Schema.makeFilter((value) => value !== closingLabel || "reserved_id"),
);

const step = Schema.Struct({
  id: stepId,
  instructions: text,
  maxTurns: Schema.optionalKey(Schema.Union([positive, Schema.Literal("unbounded")])),
  stepCompleteDescription: Schema.optionalKey(text),
  wantsToStopDescription: Schema.optionalKey(text),
});

type Step = typeof step.Type;

/** Whether a step may take more than one turn. */
function takesMoreThanOneTurn(candidate: Pick<Step, "maxTurns">): boolean {
  const maxTurns = candidate.maxTurns ?? 1;

  return maxTurns === "unbounded" || maxTurns > 1;
}

export const orderedStepsInput = Schema.Struct({
  contract: Schema.Literal("ordered-steps-input/v1"),
  instructions: Schema.optionalKey(text),
  durationMs: positive,
  farewell: Schema.optionalKey(text),
  maximumClosingDurationMs: Schema.optionalKey(positive),
  stepCompleteDescription: Schema.optionalKey(text),
  wantsToStopDescription: Schema.optionalKey(text),
  steps: Schema.Array(step).check(
    Schema.isMinLength(1),
    Schema.makeFilter(
      (steps) => new Set(steps.map(({ id }) => id)).size === steps.length || "duplicate_step_id",
    ),
  ),
}).check(
  Schema.makeFilter(
    (input) =>
      input.steps.every(
        (candidate) =>
          !takesMoreThanOneTurn(candidate) ||
          (candidate.stepCompleteDescription ?? input.stepCompleteDescription) !== undefined,
      ) || "step_complete_description_required",
  ),
);

export type OrderedStepsInput = typeof orderedStepsInput.Type;
