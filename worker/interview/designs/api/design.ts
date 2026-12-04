/**
 * The Design API: what one interview design provides. An input contract (versioned and strict;
 * model-facing wording arrives only through it), declarations (the capabilities it requires,
 * imported from their modules, its task kinds, its timer type, where the time limit and closing
 * allowance come from), and three pure functions over a private state. The input is frozen and
 * passed read-only (D11). A Design hears conversation events not tied to cut outputs, its own
 * timers, its tasks' results and the time-limit notice; never a lifecycle event (R5). The API
 * holds no storage and no I/O.
 *
 * Its view has the two base fields and the fields of the capabilities it requires, and no other:
 * its types allow a capability's fields only when it requires that capability (D7, D25). Its
 * `speak` sources are the model's reply and those its capabilities add. Its timers carry a body
 * of its declared timer type, an Effect `Schema` tagged union it matches by type and id (D26).
 *
 * The API declares every type a design consumes and produces; run/ hands values across and the
 * compiler checks that they fit the execution contract and the Lifecycle. Designs import only
 * this folder and capabilities/, so what they need is exported here.
 *
 * Piece: designs/api
 * Implements: D4, D11, R5, R6, D7, D25, D26
 * Plan: ../../../../docs/plans/runtime-target-design.md#the-design-api
 */
import { Schema } from "effect";
import {
  speakSourceSchemasOf,
  viewFieldSchemasOf,
  type AnyCapability,
  type SpeakSourceOf,
  type ViewFieldSchemas,
  type ViewFieldsOf,
} from "../../capabilities/capability.ts";
import type { ForbiddenViewFieldsOf } from "../../capabilities/registry.ts";
import type { DesignTimer, MoveOf, ProposalOf, ProposalRules, TaskValue } from "./proposal.ts";

export { Schema };

/**
 * The closing's cap when a design's input sets none (D5, #1227), the same value Product's
 * settlement cutoff allows for the closing.
 */
export { defaultMaximumClosingDurationMs } from "../../../shared/contracts/interviewLifecyclePolicy.ts";

export {
  propose,
  proposalProblems,
  requestClose,
  requestFail,
  type DesignTimer,
  type Farewell,
  type InFlight,
  type ModelSource,
  type Request,
  type TaskValue,
} from "./proposal.ts";

/** The base view: the step label, and the instructions with notes folded in (D7). */
export type BaseView = Readonly<{ stepLabel: string; instructions: string }>;

/** What the model should have now: the base fields and the required capabilities' fields. */
export type View<Caps extends readonly AnyCapability[]> = BaseView &
  ViewFieldsOf<Caps> &
  ForbiddenViewFieldsOf<Caps>;

export type Move<Caps extends readonly AnyCapability[], Timer = never> = MoveOf<
  SpeakSourceOf<Caps>,
  Timer
>;

export type Proposal<Caps extends readonly AnyCapability[], Timer = never> = ProposalOf<
  Move<Caps, Timer>
>;

/** The events a Design may hear (R5); lifecycle events are not among them. */
export type DesignEvent<Timer = never> =
  | Readonly<{ source: "driver"; kind: "participant_turn_ended"; step: string; commitId: string }>
  | Readonly<{
      source: "driver";
      kind: "participant_text_final";
      step: string;
      commitId: string;
      text: string;
    }>
  | Readonly<{
      source: "driver";
      kind: "tool_call";
      callId: string;
      name: string;
      outputId: string;
      step: string;
    }>
  | Readonly<{ source: "driver"; kind: "output_started"; outputId: string; step: string }>
  | Readonly<{
      source: "driver";
      kind: "output_ended";
      outputId: string;
      step: string;
      text: string;
    }>
  | Readonly<{ source: "clock"; kind: "time_limit" }>
  | Readonly<{
      source: "clock";
      kind: "timer_fired";
      timer: DesignTimer<Timer> & Readonly<{ owner: "design" }>;
    }>
  | Readonly<{ source: "task"; kind: "task_result"; taskId: string; result: TaskValue }>;

/** Deeply read-only: what a Design receives as its input (D11). */
export type Frozen<Value> = Value extends readonly (infer Item)[]
  ? readonly Frozen<Item>[]
  : Value extends object
    ? { readonly [Key in keyof Value]: Frozen<Value[Key]> }
    : Value;

/**
 * The input contract: its versioned name, as the Lab or Product sends it and the catalog finds
 * the design by, and the strict schema the Run applies at creation (D11).
 */
export type InputContract<Input> = Readonly<{
  version: string;
  schema: Schema.Decoder<Frozen<Input>>;
}>;

/** A design that sets no timers declares this as its timer type. */
export const noTimers: Schema.Codec<never> = Schema.Never;

export type DesignDeclarations<Input, Caps extends readonly AnyCapability[], Timer> = Readonly<{
  /** The capabilities it requires, imported from their modules (D25). */
  requires: Caps;
  taskKinds: readonly string[];
  /** Its timer type: an Effect `Schema` tagged union, or `noTimers` (D26). */
  timers: Schema.Codec<Timer, unknown>;
  timeLimitMs: (input: Frozen<Input>) => number;
  closingAllowanceMs: (input: Frozen<Input>) => number;
}>;

export type DesignStart<State, Caps extends readonly AnyCapability[], Timer> = Readonly<{
  state: State;
  opening: readonly Move<Caps, Timer>[];
}>;

export type DesignStep<State, Caps extends readonly AnyCapability[], Timer> = Readonly<{
  state: State;
  proposal: Proposal<Caps, Timer>;
}>;

export interface Design<State, Input, Caps extends readonly AnyCapability[], Timer = never> {
  readonly name: string;
  readonly input: InputContract<Input>;
  readonly declarations: DesignDeclarations<Input, Caps, Timer>;
  /** The first state and the opening moves, applied when the Run goes live (D4). */
  start(input: Frozen<Input>): DesignStart<State, Caps, Timer>;
  on(state: State, event: DesignEvent<Timer>, input: Frozen<Input>): DesignStep<State, Caps, Timer>;
  view(state: State, input: Frozen<Input>): View<Caps>;
}

/** What the Run checks a design's proposals and views against at run time (X10). */
export type DesignRules = Readonly<{ proposals: ProposalRules; viewFields: ViewFieldSchemas }>;

export function rulesOf<Input, Caps extends readonly AnyCapability[], Timer>(
  declarations: DesignDeclarations<Input, Caps, Timer>,
): DesignRules {
  return {
    proposals: {
      taskKinds: declarations.taskKinds,
      sources: speakSourceSchemasOf(declarations.requires),
      timers: declarations.timers,
    },
    viewFields: viewFieldSchemasOf(declarations.requires),
  };
}

/**
 * Freezes a value and everything reachable from it, in place. The Run freezes the input it
 * parsed from the design's contract once at creation; every call then sees that same value.
 */
export function deepFreeze<Value>(value: Value): void {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  const children: readonly unknown[] = Object.values(value);

  for (const child of children) deepFreeze(child);
}
