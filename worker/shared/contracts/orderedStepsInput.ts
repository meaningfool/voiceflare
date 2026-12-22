/**
 * The ordered-steps conversation's input format, `ordered-steps-input/v1`, as an application such
 * as Lab builds and sends it: the conversation as a non-empty list of steps run in order, each
 * with its own instructions, and what Runtime needs to judge when a step is done and when the
 * participant wants to stop. Every text is the application's; Runtime inserts no wording of its
 * own. Runtime's ordered-steps design checks it strictly when a Run starts
 * (`worker/runtime-core/designs/orderedSteps/input.ts`), and a compile contract keeps this type
 * equal to what that check accepts (`orderedSteps/applicationInput.typecheck.ts`).
 *
 * Every text is non-blank and every number a positive whole number. The check also refuses:
 *
 * - a step `id` that is empty, starts or ends with a space, repeats another step's, or is
 *   `closing`, the closing's own label;
 * - a step that may take more than one turn (`maxTurns` above 1, or `unbounded`) with no
 *   `stepCompleteDescription`, its own or the flow's, to know when it is done.
 */
export type OrderedStepsInput = Readonly<{
  contract: "ordered-steps-input/v1";
  /** Instructions shared by every step, put ahead of each step's own with a blank line. */
  instructions?: string;
  /** The conversation's time limit, before the closing. */
  durationMs: number;
  /** The sentence the closing speaks, word for word; absent, the closing speaks none. */
  farewell?: string;
  /** The closing's cap; absent, Runtime uses 45 s. */
  maximumClosingDurationMs?: number;
  /** When a step is complete, which the decision model judges; a step's own overrides it. */
  stepCompleteDescription?: string;
  /**
   * When the participant wants to stop, which the decision model judges; a step's own overrides
   * it. Absent at both levels, the participant cannot stop the conversation early on that step.
   */
  wantsToStopDescription?: string;
  /** The steps, in the order they run: at least one. */
  steps: readonly OrderedStep[];
}>;

/** One step of an ordered-steps conversation. */
type OrderedStep = Readonly<{
  id: string;
  instructions: string;
  /** The participant turns the step takes at most: `1` when absent, or `unbounded`. */
  maxTurns?: number | "unbounded";
  stepCompleteDescription?: string;
  wantsToStopDescription?: string;
}>;
