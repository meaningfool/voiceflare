import { describe, expect, it } from "vitest";

import { orderedStepsStarterTexts } from "../content/presets";
import {
  blankOrderedStep,
  buildOrderedStepsInput,
  orderedStepsProblem,
  orderedStepsStarterDraft,
  type LabOrderedStepDraft,
  type LabOrderedStepsDraft,
} from "./conversationPresets";

/** The starter with some of its fields changed. */
const starterWith = (change: Partial<LabOrderedStepsDraft>): LabOrderedStepsDraft => ({
  ...orderedStepsStarterDraft,
  ...change,
});

/** The starter with its `index`th step changed. */
const stepChanged = (index: number, change: Partial<LabOrderedStepDraft>): LabOrderedStepsDraft =>
  starterWith({
    steps: orderedStepsStarterDraft.steps.map((step, at) =>
      at === index ? { ...step, ...change } : step,
    ),
  });

describe("Lab's ordered-steps form", () => {
  it("makes the starter's ordered-steps-input/v1 input: the everyday tool interview, its opening in one turn and each question in up to two", () => {
    expect(buildOrderedStepsInput(orderedStepsStarterDraft, 300_000)).toEqual({
      contract: "ordered-steps-input/v1",
      instructions: orderedStepsStarterTexts.instructions,
      durationMs: 300_000,
      farewell: "That's everything I wanted to ask. Thank you for your time, and goodbye.",
      stepCompleteDescription: orderedStepsStarterTexts.stepCompleteDescription,
      wantsToStopDescription: orderedStepsStarterTexts.wantsToStopDescription,
      steps: [
        { id: "opening", instructions: orderedStepsStarterTexts.steps.opening, maxTurns: 1 },
        { id: "recent_use", instructions: orderedStepsStarterTexts.steps.recentUse, maxTurns: 2 },
        { id: "friction", instructions: orderedStepsStarterTexts.steps.friction, maxTurns: 2 },
        { id: "value", instructions: orderedStepsStarterTexts.steps.value, maxTurns: 2 },
      ],
    });
    // The starter shares its Role and Style with every step, and nothing after them.
    expect(orderedStepsStarterTexts.instructions).toMatch(/^## Role\n\n[^#]+\n## Style\n\n[^#]+$/u);
  });

  it("sends its texts as typed, leaves out the blank optional ones, and names a step's own descriptions, its unbounded turns and the closing's cap", () => {
    const draft: LabOrderedStepsDraft = {
      instructions: "  ",
      stepCompleteDescription: "",
      wantsToStopDescription: " ",
      farewell: "",
      maximumClosingDuration: "20",
      steps: [
        { ...blankOrderedStep([]), id: "a", instructions: "  First.  " },
        {
          ...blankOrderedStep([]),
          key: 2,
          id: "b",
          instructions: "Second.",
          maxTurns: "",
          unbounded: true,
          stepCompleteDescription: " Done when answered. ",
          wantsToStopDescription: "Asks to stop.",
        },
      ],
    };

    expect(buildOrderedStepsInput(draft, 60_000)).toEqual({
      contract: "ordered-steps-input/v1",
      durationMs: 60_000,
      maximumClosingDurationMs: 20_000,
      steps: [
        { id: "a", instructions: "  First.  ", maxTurns: 1 },
        {
          id: "b",
          instructions: "Second.",
          maxTurns: "unbounded",
          stepCompleteDescription: " Done when answered. ",
          wantsToStopDescription: "Asks to stop.",
        },
      ],
    });
  });

  it("adds a blank step of one turn, on a key no other step has", () => {
    expect(blankOrderedStep(orderedStepsStarterDraft.steps)).toEqual({
      key: 5,
      id: "",
      instructions: "",
      maxTurns: "1",
      unbounded: false,
      stepCompleteDescription: "",
      wantsToStopDescription: "",
    });
    expect(blankOrderedStep([]).key).toBe(1);
  });

  it.each([
    ["no step", starterWith({ steps: [] }), { code: "no_steps" }],
    ["a blank step ID", stepChanged(1, { id: " " }), { code: "blank_step_id", step: 2 }],
    [
      "an untrimmed step ID",
      stepChanged(2, { id: "friction " }),
      { code: "untrimmed_step_id", step: 3 },
    ],
    [
      "the closing's own label as a step ID",
      stepChanged(0, { id: "closing" }),
      { code: "reserved_step_id", step: 1 },
    ],
    [
      "a step ID already taken",
      stepChanged(3, { id: "recent_use" }),
      { code: "duplicate_step_id", step: 4 },
    ],
    [
      "a step without instructions",
      stepChanged(1, { instructions: "\n" }),
      { code: "blank_step_instructions", step: 2 },
    ],
    ["max turns of 0", stepChanged(0, { maxTurns: "0" }), { code: "invalid_max_turns", step: 1 }],
    [
      "max turns not whole",
      stepChanged(0, { maxTurns: "1.5" }),
      { code: "invalid_max_turns", step: 1 },
    ],
    ["blank max turns", stepChanged(0, { maxTurns: "" }), { code: "invalid_max_turns", step: 1 }],
    [
      "a multi-turn step and no step complete description",
      starterWith({ stepCompleteDescription: " " }),
      { code: "step_complete_description_required", step: 2 },
    ],
    [
      "an unbounded step and no step complete description",
      starterWith({
        stepCompleteDescription: "",
        steps: [{ ...blankOrderedStep([]), id: "a", instructions: "Ask.", unbounded: true }],
      }),
      { code: "step_complete_description_required", step: 1 },
    ],
    [
      "a closing of 0 s",
      starterWith({ maximumClosingDuration: "0" }),
      { code: "invalid_closing_duration" },
    ],
    [
      "a closing over an hour",
      starterWith({ maximumClosingDuration: "3601" }),
      { code: "invalid_closing_duration" },
    ],
    [
      "a closing not whole",
      starterWith({ maximumClosingDuration: "1.5" }),
      { code: "invalid_closing_duration" },
    ],
  ])("refuses %s, as Runtime's check does, with its first problem", (_, draft, problem) => {
    expect(orderedStepsProblem(draft)).toEqual(problem);
    expect(() => buildOrderedStepsInput(draft, 300_000)).toThrow(problem.code);
  });

  it("takes a multi-turn step whose own step complete description stands in for the flow's", () => {
    const draft = starterWith({
      stepCompleteDescription: "",
      steps: orderedStepsStarterDraft.steps.map((step) =>
        step.maxTurns === "1" ? step : { ...step, stepCompleteDescription: `<${step.id} done>` },
      ),
    });

    expect(orderedStepsProblem(draft)).toBeNull();
    expect(buildOrderedStepsInput(draft, 300_000).steps.at(1)).toEqual({
      id: "recent_use",
      instructions: orderedStepsStarterTexts.steps.recentUse,
      maxTurns: 2,
      stepCompleteDescription: "<recent_use done>",
    });
  });

  it("refuses a conversation of no duration", () => {
    expect(() => buildOrderedStepsInput(orderedStepsStarterDraft, 0)).toThrow("invalid_duration");
  });
});
