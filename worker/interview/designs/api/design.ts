/**
 * The Design API: what one interview design provides. An input contract (versioned and strict;
 * model-facing wording arrives only through it), declarations (its timer type, where the time
 * limit and closing allowance come from), and three pure functions over a private state. The
 * input is frozen and passed read-only (D11). A Design hears conversation events not tied to cut
 * outputs, its own timers and the time-limit notice; never a lifecycle event (R5). The API holds
 * no storage and no I/O.
 *
 * Its view is what the model should have now: the step label, the instructions and the tools it
 * offers, and nothing else (D7). Every reply is automatic: the model replies when the
 * participant's turn ends. Its timers carry a body of its declared timer type, an Effect
 * `Schema` tagged union it matches by type and id (D26).
 *
 * The API declares every type a design consumes and produces; run/ hands values across and the
 * compiler checks that they fit the execution contract and the Lifecycle. Designs import only
 * this folder, so what they need is exported here.
 *
 * Piece: designs/api
 * Implements: D4, D11, R5, R6, D7, D26, X10
 * Plan: ../../../../docs/plans/runtime-target-design.md#the-design-api
 */
import { Schema } from "effect";
import type { DesignTimer, MoveOf, ProposalOf, ProposalRules } from "./proposal.ts";
import { strictProblems } from "./strict.ts";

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
  type Request,
} from "./proposal.ts";

/** A tool the view offers the model: its name, and its description from the design's input. */
export type ToolOffer = Readonly<{ name: string; description: string }>;

/** What the model should have now: the step label, the instructions and the tools (D7). */
export type View = Readonly<{
  stepLabel: string;
  instructions: string;
  tools: readonly ToolOffer[];
}>;

export type Move<Timer = never> = MoveOf<Timer>;

export type Proposal<Timer = never> = ProposalOf<Move<Timer>>;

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
    }>;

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

export type DesignDeclarations<Input, Timer> = Readonly<{
  /** Its timer type: an Effect `Schema` tagged union, or `noTimers` (D26). */
  timers: Schema.Codec<Timer, unknown>;
  timeLimitMs: (input: Frozen<Input>) => number;
  closingAllowanceMs: (input: Frozen<Input>) => number;
}>;

export type DesignStart<State, Timer> = Readonly<{
  state: State;
  opening: readonly Move<Timer>[];
}>;

export type DesignStep<State, Timer> = Readonly<{ state: State; proposal: Proposal<Timer> }>;

export interface Design<State, Input, Timer = never> {
  readonly name: string;
  readonly input: InputContract<Input>;
  readonly declarations: DesignDeclarations<Input, Timer>;
  /** The first state and the opening moves, applied when the Run goes live (D4). */
  start(input: Frozen<Input>): DesignStart<State, Timer>;
  on(state: State, event: DesignEvent<Timer>, input: Frozen<Input>): DesignStep<State, Timer>;
  view(state: State, input: Frozen<Input>): View;
}

/** What the Run checks a design's proposals against at run time (X10). */
export function rulesOf<Input, Timer>(
  declarations: DesignDeclarations<Input, Timer>,
): ProposalRules {
  return { timers: declarations.timers };
}

const toolOffer = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/u)),
  description: Schema.String,
});

const viewSchema = Schema.Struct({
  stepLabel: Schema.NonEmptyString,
  instructions: Schema.String,
  tools: Schema.Array(toolOffer).check(
    Schema.makeFilter(
      (offers) =>
        new Set(offers.map((tool) => tool.name)).size === offers.length || "duplicate_tool_name",
    ),
  ),
});

/**
 * The problems with a view, checked strictly: a view carrying anything else, or tools without
 * valid, distinct names, is a fault in custom code and fails the Run (X10). Empty when valid.
 */
export function viewProblems(view: View): readonly string[] {
  return strictProblems(viewSchema, view, "view");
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
