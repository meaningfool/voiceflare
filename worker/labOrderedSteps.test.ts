// Lab's ordered-steps form against Runtime's own check of `ordered-steps-input/v1`
// (worker/runtime-core/designs/orderedSteps/input.ts): every input the form makes, the starter's
// and its variations, is one Runtime accepts, and every form it refuses describes an input Runtime
// refuses too, so that Lab disables Start exactly when Runtime would refuse the Start.
import { describe, expect, it } from "vitest";
import {
  blankOrderedStep,
  buildOrderedStepsInput,
  orderedStepsProblem,
  orderedStepsStarterDraft,
  type LabOrderedStepsDraft,
} from "../src/apps/lab/data/conversationPresets.ts";
import type { DesignInput } from "./runtime-core/catalog.ts";
import { strictProblems } from "./runtime-core/designs/api/strict.ts";
import { orderedStepsDesign } from "./runtime-core/designs/orderedSteps/design.ts";

/** What Runtime's check finds wrong with an input: nothing when it accepts it. */
const runtimeProblems = (input: DesignInput) =>
  strictProblems(orderedStepsDesign.input.schema, input, "input");

const starter = orderedStepsStarterDraft;

/** The starter's input, as Lab sends it, as JSON a case changes. */
const starterInput = () => buildOrderedStepsInput(starter, 300_000);

/** The starter's form with its `index`th step changed. */
const stepChanged = (
  index: number,
  change: Partial<LabOrderedStepsDraft["steps"][number]>,
): LabOrderedStepsDraft => ({
  ...starter,
  steps: starter.steps.map((step, at) => (at === index ? { ...step, ...change } : step)),
});

/** The starter's input with its steps' fields changed, one change per step at most. */
const withStepFields = (changes: Readonly<Record<number, Record<string, unknown>>>) => {
  const input = buildOrderedStepsInput(starter, 300_000);

  return {
    ...input,
    steps: input.steps.map((step, index) => ({ ...step, ...changes[index] })),
  };
};

describe("Lab's ordered-steps form and Runtime's check", () => {
  it.each<readonly [string, LabOrderedStepsDraft]>([
    ["the starter", starter],
    ["the starter with a closing cap", { ...starter, maximumClosingDuration: "30" }],
    [
      "the starter with nothing optional",
      {
        ...starter,
        instructions: "",
        wantsToStopDescription: "",
        farewell: "",
        stepCompleteDescription: "",
        steps: [{ ...blankOrderedStep([]), id: "only", instructions: "Ask." }],
      },
    ],
    [
      "the starter with an unbounded step and a step's own descriptions",
      {
        ...starter,
        steps: [
          ...starter.steps,
          {
            ...blankOrderedStep(starter.steps),
            id: "more",
            instructions: "Ask for more.",
            unbounded: true,
            stepCompleteDescription: "<own>",
            wantsToStopDescription: "<own>",
          },
        ],
      },
    ],
  ])("makes an input Runtime accepts from %s", (_, draft) => {
    expect(runtimeProblems(buildOrderedStepsInput(draft, 300_000))).toEqual([]);
  });

  /**
   * Each form Lab refuses, with the problem it names, beside the input it describes, which Runtime
   * must refuse too.
   */
  const refusals: readonly (readonly [string, LabOrderedStepsDraft, string, DesignInput])[] = [
    ["no step", { ...starter, steps: [] }, "no_steps", { ...starterInput(), steps: [] }],
    [
      "a step ID with a space at its end",
      stepChanged(0, { id: "opening " }),
      "untrimmed_step_id",
      withStepFields({ 0: { id: "opening " } }),
    ],
    [
      "the closing's label as a step ID",
      stepChanged(0, { id: "closing" }),
      "reserved_step_id",
      withStepFields({ 0: { id: "closing" } }),
    ],
    [
      "a step ID taken twice",
      stepChanged(1, { id: "opening" }),
      "duplicate_step_id",
      withStepFields({ 1: { id: "opening" } }),
    ],
    [
      "blank step instructions",
      stepChanged(2, { instructions: " " }),
      "blank_step_instructions",
      withStepFields({ 2: { instructions: " " } }),
    ],
    [
      "max turns of 0",
      stepChanged(0, { maxTurns: "0" }),
      "invalid_max_turns",
      withStepFields({ 0: { maxTurns: 0 } }),
    ],
    [
      "multi-turn steps with no step complete description",
      { ...starter, stepCompleteDescription: "" },
      "step_complete_description_required",
      Object.fromEntries(
        Object.entries(starterInput()).filter(([field]) => field !== "stepCompleteDescription"),
      ),
    ],
    [
      "a closing of 0 s",
      { ...starter, maximumClosingDuration: "0" },
      "invalid_closing_duration",
      { ...starterInput(), maximumClosingDurationMs: 0 },
    ],
  ];

  it.each(refusals)(
    "refuses %s, as Runtime refuses the input it describes",
    (_, draft, code, input) => {
      expect(orderedStepsProblem(draft)?.code).toBe(code);
      expect(runtimeProblems(input).length).toBeGreaterThan(0);
    },
  );
});
