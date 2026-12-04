/**
 * Test support: small test designs on the real Design API, for the scenarios a shipped design does not cover.
 * All wording comes from their input; the tests pass placeholders, never model-facing text.
 *
 * - A held step with a completeness check (E4): when the participant's text is final, a
 *   `completeness` task checks it, with a `Fallback` timer of its own type (D26); ids come from
 *   a counter, and a new check replaces the one before. A complete result clears the timer and
 *   the interviewer replies; an incomplete one waits for more; the fallback replies anyway. A
 *   result or a timer for an older check is matched by id and ignored. It requires held replies
 *   only.
 * - A background lookup (B1): each answer starts a `lookup`; its result is folded into the view
 *   as a note, whatever the step by then. A `next_question` tool moves through the steps.
 * - A theme tracker (B2): each answer starts a `themes` task; its result only updates the
 *   state.
 *
 * Piece: designs/api (test support)
 * Implements: E4, B1, B2
 * Plan: ../../../../docs/plans/runtime-target-design.md#examples
 */
import { automaticReply } from "../../capabilities/automaticReply.ts";
import { heldReply } from "../../capabilities/heldReply.ts";
import { toolCalls } from "../../capabilities/toolCalls.ts";
import { noTimers, propose, Schema, type Design, type Move } from "./design.ts";

const positive = Schema.Finite.check(Schema.isGreaterThan(0));

const backgroundInput = Schema.Struct({
  steps: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  toolDescription: Schema.NonEmptyString,
  /** Placed before each note folded into the instructions; its wording is the caller's. */
  noteHeading: Schema.NonEmptyString,
  fallbackMs: positive,
  timeLimitMs: positive,
  closingAllowanceMs: positive,
});

export type BackgroundInput = typeof backgroundInput.Type;

const declarations = {
  timeLimitMs: (input: Readonly<{ timeLimitMs: number }>) => input.timeLimitMs,
  closingAllowanceMs: (input: Readonly<{ closingAllowanceMs: number }>) => input.closingAllowanceMs,
};

const speakReply = { kind: "speak", source: { kind: "model" }, inFlight: "finish" } as const;

const opening = [speakReply];

type CheckState = Readonly<{
  checks: number;
  waiting: Readonly<{ taskId: string; timerId: string }> | null;
}>;

/** The held step's timer type: the fallback reply when no complete result came (D26). */
const CheckTimer = Schema.TaggedUnion({ Fallback: {} });

type CheckTimer = typeof CheckTimer.Type;

const held = [heldReply] as const;

export const heldCheckDesign: Design<CheckState, BackgroundInput, typeof held, CheckTimer> = {
  name: "held-check",
  input: { version: "held-check-input/test", schema: backgroundInput },
  declarations: {
    requires: held,
    taskKinds: ["completeness"],
    timers: CheckTimer,
    ...declarations,
  },
  start: () => ({ state: { checks: 0, waiting: null }, opening }),
  on: (state, event, input) => {
    if (event.kind === "participant_text_final") {
      const checks = state.checks + 1;
      const waiting = { taskId: `check-${String(checks)}`, timerId: `fallback-${String(checks)}` };

      const replaced: readonly Move<typeof held, CheckTimer>[] =
        state.waiting === null
          ? []
          : [
              { kind: "cancel_task", taskId: state.waiting.taskId },
              { kind: "clear_timer", timerId: state.waiting.timerId },
            ];

      return {
        state: { checks, waiting },
        proposal: propose(
          ...replaced,
          {
            kind: "start_task",
            taskId: waiting.taskId,
            taskKind: "completeness",
            input: event.text,
          },
          {
            kind: "set_timer",
            timer: { id: waiting.timerId, body: CheckTimer.cases.Fallback.make({}) },
            afterMs: input.fallbackMs,
          },
        ),
      };
    }

    const waiting = state.waiting;

    if (event.kind === "task_result" && event.taskId === waiting?.taskId) {
      if (event.result !== "complete") return { state, proposal: propose() };

      return {
        state: { ...state, waiting: null },
        proposal: propose<Move<typeof held, CheckTimer>>(
          { kind: "clear_timer", timerId: waiting.timerId },
          speakReply,
        ),
      };
    }

    if (event.kind === "timer_fired")
      return CheckTimer.match(event.timer.body, {
        Fallback: () =>
          event.timer.id === waiting?.timerId
            ? { state: { ...state, waiting: null }, proposal: propose(speakReply) }
            : { state, proposal: propose<Move<typeof held, CheckTimer>>() },
      });

    return { state, proposal: propose() };
  },
  view: (_state, input) => ({
    stepLabel: "held",
    instructions: input.steps[0] ?? "",
    replyMode: "held",
  }),
};

type LookupState = Readonly<{ step: number; lookups: number; notes: readonly string[] }>;

const lookupRequires = [automaticReply, toolCalls] as const;

export const lookupDesign: Design<LookupState, BackgroundInput, typeof lookupRequires> = {
  name: "lookup",
  input: { version: "lookup-input/test", schema: backgroundInput },
  declarations: {
    requires: lookupRequires,
    taskKinds: ["lookup"],
    timers: noTimers,
    ...declarations,
  },
  start: () => ({ state: { step: 0, lookups: 0, notes: [] }, opening }),
  on: (state, event, input) => {
    switch (event.kind) {
      case "participant_text_final": {
        const lookups = state.lookups + 1;

        return {
          state: { ...state, lookups },
          proposal: propose({
            kind: "start_task",
            taskId: `lookup-${String(lookups)}`,
            taskKind: "lookup",
            input: event.text,
          }),
        };
      }

      case "task_result":
        return typeof event.result === "string"
          ? { state: { ...state, notes: [...state.notes, event.result] }, proposal: propose() }
          : { state, proposal: propose() };
      case "tool_call":
        return event.name === "next_question" && state.step + 1 < input.steps.length
          ? {
              state: { ...state, step: state.step + 1 },
              proposal: propose({ kind: "speak", source: { kind: "model" }, inFlight: "cut" }),
            }
          : { state, proposal: propose() };
      case "output_ended":
      case "output_started":
      case "participant_turn_ended":
      case "time_limit":
      case "timer_fired":
        return { state, proposal: propose() };
    }
  },
  view: (state, input) => ({
    stepLabel: `step-${String(state.step + 1)}`,
    instructions: [
      input.steps[state.step] ?? "",
      ...state.notes.map((note) => `${input.noteHeading} ${note}`),
    ].join("\n"),
    tools: [{ name: "next_question", description: input.toolDescription }],
    replyMode: "automatic",
  }),
};

type ThemesState = Readonly<{ answers: number; themes: readonly string[] }>;

const automatic = [automaticReply] as const;

export const themesDesign: Design<ThemesState, BackgroundInput, typeof automatic> = {
  name: "themes",
  input: { version: "themes-input/test", schema: backgroundInput },
  declarations: { requires: automatic, taskKinds: ["themes"], timers: noTimers, ...declarations },
  start: () => ({ state: { answers: 0, themes: [] }, opening }),
  on: (state, event) => {
    if (event.kind === "participant_text_final") {
      const answers = state.answers + 1;

      return {
        state: { ...state, answers },
        proposal: propose({
          kind: "start_task",
          taskId: `themes-${String(answers)}`,
          taskKind: "themes",
          input: event.text,
        }),
      };
    }

    if (event.kind === "task_result" && Array.isArray(event.result))
      return {
        state: {
          ...state,
          themes: event.result.filter((theme): theme is string => typeof theme === "string"),
        },
        proposal: propose(),
      };

    return { state, proposal: propose() };
  },
  view: (_state, input) => ({
    stepLabel: "interviewing",
    instructions: input.steps[0] ?? "",
    replyMode: "automatic",
  }),
};
