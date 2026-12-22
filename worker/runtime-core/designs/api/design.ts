/**
 * The Design API: what one conversation design provides. An input contract (versioned and strict;
 * model-facing wording arrives only through it), declarations (its timer type, where the time
 * limit and closing allowance come from, how replies start and whether it observes), and three
 * pure functions over a private state. The input is frozen and passed read-only. A Design hears
 * conversation events not tied to cut outputs, how much of an output the execution cut was
 * delivered, the answers to its observations, its own timers and the time-limit notice; never a
 * lifecycle event. The API holds no storage and no I/O.
 *
 * Its view is what the model should have now: the step label, the instructions and the tools it
 * offers, and nothing else. Its reply mode is static: `automatic`, the model replies when the
 * participant's turn ends, or `gated`, no reply starts unless the Design asks for one (`speak`).
 * A design that declares `observe` may ask the execution's decision model typed questions,
 * silently (`observe`). The Run starts a design only on an execution that supports both. Its
 * timers carry a body of its declared timer type, an Effect `Schema` tagged union it matches by
 * type and id.
 *
 * With the step it takes on an event, a design may return the turn decision it made
 * (`decision.ts`): the Run logs it, checked, and stores nothing of it.
 *
 * The API declares every type a design consumes and produces; run/ hands values across and the
 * compiler checks that they fit the execution contract and the Lifecycle. Designs import only
 * this folder, so what they need is exported here.
 *
 * Piece: designs/api
 * Implements: none
 */
import { Schema } from "effect";
import type { Decision } from "./decision.ts";
import type {
  DesignTimer,
  MoveOf,
  ObservationQuestion,
  ObservationQuestions,
  ProposalOf,
  ProposalRules,
} from "./proposal.ts";
import { strictProblems } from "./strict.ts";

export { Schema };

export type { Decision, ObservedValue } from "./decision.ts";

export type { ObservationQuestion, ObservationQuestions };

/**
 * The closing's cap when a design's input sets none (#1227).
 */
export { defaultMaximumClosingDurationMs } from "../../../shared/contracts/runtimeLifecyclePolicy.ts";

export { propose, proposalProblems, requestClose, type Farewell } from "./proposal.ts";

/** A tool the view offers the model: its name, and its description from the design's input. */
type ToolOffer = Readonly<{ name: string; description: string }>;

/** What the model should have now: the step label, the instructions and the tools. */
export type View = Readonly<{
  stepLabel: string;
  instructions: string;
  tools: readonly ToolOffer[];
}>;

type Move<Timer = never> = MoveOf<Timer>;

type Proposal<Timer = never> = ProposalOf<Move<Timer>>;

/**
 * One typed answer to an observation's question: a boolean, with, optionally, the probability of
 * `true` the decision model gave, finite in [0, 1], kept even when the value is `false`.
 */
export type ObservationAnswer = Readonly<{
  kind: "boolean";
  value: boolean;
  probability?: number;
}>;

/** An observation's answers, by the names of the questions it asked. */
type ObservationAnswers = Readonly<Record<string, ObservationAnswer>>;

/** The events a Design may hear; lifecycle events are not among them. */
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
      /** Whether any of its audio started: an output that ended with none was never heard. */
      audioStarted: boolean;
    }>
  /**
   * The execution cut an output: whether its audio had started by then, how long it had played,
   * the words heard, and whether its speech gave word timings (without them, the heard text is
   * the output's whole text once its audio started). Heard or not, every cut output has one.
   */
  | Readonly<{
      source: "execution";
      kind: "output_delivery_cut";
      outputId: string;
      step: string;
      started: boolean;
      heardMs: number;
      heardText: string;
      hasWordTimings: boolean;
    }>
  /** The answers to an observation the design asked for, under the id it gave. */
  | Readonly<{
      source: "driver";
      kind: "observation_result";
      observationId: string;
      answers: ObservationAnswers;
    }>
  | Readonly<{ source: "clock"; kind: "time_limit" }>
  | Readonly<{
      source: "clock";
      kind: "timer_fired";
      timer: DesignTimer<Timer> & Readonly<{ owner: "design" }>;
    }>;

/** Deeply read-only: what a Design receives as its input. */
export type Frozen<Value> = Value extends readonly (infer Item)[]
  ? readonly Frozen<Item>[]
  : Value extends object
    ? { readonly [Key in keyof Value]: Frozen<Value[Key]> }
    : Value;

/**
 * The input contract: its versioned name, as the application sends it and the catalog finds
 * the design by, and the strict schema the Run applies at creation.
 */
type InputContract<Input> = Readonly<{
  version: string;
  schema: Schema.Decoder<Frozen<Input>>;
}>;

/** A design that sets no timers declares this as its timer type. */
export const noTimers: Schema.Codec<never> = Schema.Never;

/**
 * How replies start: `automatic`, the model replies when the participant's turn ends; `gated`, no
 * reply starts unless the Design asks for one (`speak`).
 */
export type ReplyMode = "automatic" | "gated";

export type DesignDeclarations<Input, Timer> = Readonly<{
  /** Its timer type: an Effect `Schema` tagged union, or `noTimers`. */
  timers: Schema.Codec<Timer, unknown>;
  timeLimitMs: (input: Frozen<Input>) => number;
  closingAllowanceMs: (input: Frozen<Input>) => number;
  /** How replies start: one mode, the execution must support it. */
  replies: ReplyMode;
  /** Whether it asks the execution's decision model questions (`observe`); off when absent. */
  observe?: boolean;
}>;

type DesignStart<State, Timer> = Readonly<{
  state: State;
  opening: readonly Move<Timer>[];
}>;

type DesignStep<State, Timer> = Readonly<{
  state: State;
  proposal: Proposal<Timer>;
  /** The turn decision made on this event, if one was: logged by the Run, never stored. */
  decision?: Decision;
}>;

export interface Design<State, Input, Timer = never> {
  readonly name: string;
  readonly input: InputContract<Input>;
  readonly declarations: DesignDeclarations<Input, Timer>;
  /** The first state and the opening moves, applied when the Run goes live. */
  start(input: Frozen<Input>): DesignStart<State, Timer>;
  on(state: State, event: DesignEvent<Timer>, input: Frozen<Input>): DesignStep<State, Timer>;
  view(state: State, input: Frozen<Input>): View;
}

/** What the Run checks a design's proposals against at run time. */
export function rulesOf<Input, Timer>(
  declarations: DesignDeclarations<Input, Timer>,
): ProposalRules {
  return { timers: declarations.timers, observe: declarations.observe === true };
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
 * valid, distinct names, is a fault in custom code and fails the Run. Empty when valid.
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
