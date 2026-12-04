/**
 * Test support: a design whose tools change with its step, for X4's rule that a call is checked
 * against the view its reply started from. Step 1 offers `next_question`; a task's result,
 * started with the opening, moves it to step 2, which offers `finish_interview` instead, without
 * speaking. Every call it hears is noted in its state and changes nothing else. Its wording comes
 * from its placeholder input.
 *
 * Piece: designs/api (test support)
 * Implements: none
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */
import { automaticReply } from "../../capabilities/automaticReply.ts";
import { toolCalls } from "../../capabilities/toolCalls.ts";
import { noTimers, propose, Schema, type Design } from "./design.ts";

export type ToolViewsInput = Readonly<{ steps: readonly string[]; toolDescription: string }>;

const requires = [automaticReply, toolCalls] as const;

export const toolViewsDesign: Design<number, ToolViewsInput, typeof requires> = {
  name: "tool-views",
  input: {
    version: "tool-views/test",
    schema: Schema.Struct({ steps: Schema.Array(Schema.String), toolDescription: Schema.String }),
  },
  declarations: {
    requires,
    taskKinds: ["move_on"],
    timers: noTimers,
    timeLimitMs: () => 600_000,
    closingAllowanceMs: () => 10_000,
  },
  start: () => ({
    state: 1,
    opening: [
      { kind: "speak", source: { kind: "model" }, inFlight: "finish" },
      { kind: "start_task", taskId: "move-1", taskKind: "move_on", input: null },
    ],
  }),
  on: (step, event) => ({
    state: event.kind === "task_result" ? 2 : step,
    proposal: propose(),
  }),
  view: (step, input) => ({
    stepLabel: `step-${String(step)}`,
    instructions: input.steps[step - 1] ?? "",
    tools: [
      {
        name: step === 1 ? "next_question" : "finish_interview",
        description: input.toolDescription,
      },
    ],
    replyMode: "automatic",
  }),
};

export const toolViewsInput = {
  steps: ["<step 1>", "<step 2>"],
  toolDescription: "<tool>",
};
