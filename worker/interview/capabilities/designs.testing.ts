/**
 * Test support: the small designs the capabilities' conformance tests run, one per capability.
 * All wording comes from their placeholder input.
 *
 * Piece: capabilities (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import { noTimers, propose, Schema, type Design } from "../designs/api/design.ts";
import { automaticReply } from "./automaticReply.ts";
import type { StepsInput } from "./conformance.testing.ts";
import { heldReply } from "./heldReply.ts";
import { toolCalls } from "./toolCalls.ts";
import { verbatimSentence } from "./verbatimSentence.ts";

const stepsSchema = Schema.Struct({
  steps: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  toolDescription: Schema.NonEmptyString,
  sentence: Schema.NonEmptyString,
});

const declarations = {
  taskKinds: [],
  timers: noTimers,
  timeLimitMs: () => 600_000,
  closingAllowanceMs: () => 10_000,
};

const automatic = [automaticReply] as const;

/** Automatic replies: each turn moves to the next step, so the view changes with every turn. */
export const perTurnDesign: Design<number, StepsInput, typeof automatic> = {
  name: "conformance-per-turn",
  input: { version: "conformance-per-turn/test", schema: stepsSchema },
  declarations: { requires: automatic, ...declarations },
  start: () => ({ state: 0, opening: [] }),
  on: (step, event) => ({
    state: event.kind === "participant_turn_ended" ? step + 1 : step,
    proposal: propose(),
  }),
  view: (step, input) => ({
    stepLabel: `step-${String(step + 1)}`,
    instructions: input.steps[step] ?? "<after>",
    replyMode: "automatic",
  }),
};

const held = [heldReply] as const;

/** Held replies: when the participant's text is final, the Design starts the reply. */
export const heldDesign: Design<number, StepsInput, typeof held> = {
  name: "conformance-held",
  input: { version: "conformance-held/test", schema: stepsSchema },
  declarations: { requires: held, ...declarations },
  start: () => ({ state: 0, opening: [] }),
  on: (step, event) =>
    event.kind === "participant_text_final"
      ? {
          state: step + 1,
          proposal: propose({ kind: "speak", source: { kind: "model" }, inFlight: "finish" }),
        }
      : { state: step, proposal: propose() },
  view: (step, input) => ({
    stepLabel: `step-${String(step + 1)}`,
    instructions: input.steps[step] ?? "<after>",
    replyMode: "held",
  }),
};

const tools = [automaticReply, toolCalls] as const;

/** Tool calls: each step offers `next_question`, which moves on and speaks at once. */
export const toolDesign: Design<number, StepsInput, typeof tools> = {
  name: "conformance-tools",
  input: { version: "conformance-tools/test", schema: stepsSchema },
  declarations: { requires: tools, ...declarations },
  start: () => ({
    state: 0,
    opening: [{ kind: "speak", source: { kind: "model" }, inFlight: "finish" }],
  }),
  on: (step, event) =>
    event.kind === "tool_call" && event.name === "next_question"
      ? {
          state: step + 1,
          proposal: propose({ kind: "speak", source: { kind: "model" }, inFlight: "cut" }),
        }
      : { state: step, proposal: propose() },
  view: (step, input) => ({
    stepLabel: `step-${String(step + 1)}`,
    instructions: input.steps[step] ?? "<after>",
    tools: [{ name: "next_question", description: input.toolDescription }],
    replyMode: "automatic",
  }),
};

const sentence = [heldReply, verbatimSentence] as const;

/** Verbatim sentences: when the participant's text is final, the interviewer says one. */
export const sentenceDesign: Design<null, StepsInput, typeof sentence> = {
  name: "conformance-sentence",
  input: { version: "conformance-sentence/test", schema: stepsSchema },
  declarations: { requires: sentence, ...declarations },
  start: () => ({ state: null, opening: [] }),
  on: (state, event, input) => ({
    state,
    proposal:
      event.kind === "participant_text_final"
        ? propose({
            kind: "speak",
            source: { kind: "sentence", text: input.sentence },
            inFlight: "finish",
          })
        : propose(),
  }),
  view: (_state, input) => ({
    stepLabel: "speaking",
    instructions: input.steps[0] ?? "",
    replyMode: "held",
  }),
};
