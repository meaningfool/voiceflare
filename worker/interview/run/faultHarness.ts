/**
 * The fault harness, and the Design's host in memory (S2). Every call into custom code is
 * guarded: an exception from `start`, `on`, `view` or the declarations, a proposal or opening
 * moves outside the closed lists (including a task kind the design did not declare, a `speak`
 * source no required capability adds, a timer body not of the design's timer type, or a timer
 * of no finite length), or a view that fails the base view schema plus the fields of the
 * capabilities the design requires, is a fault, and a fault fails the Run in the same pass
 * (X10). The input is the value the Run parsed from the design's contract, frozen once; the same
 * read-only value is passed to every call (D11, R6). The Design's state and its type parameters
 * are held in a closure, so nothing outside the Design can read them (D11); the host is an
 * immutable value. The clock hands a design timer back unchanged; the host checks it against the
 * design's timer type before the design matches it (D26).
 *
 * Piece: run
 * Implements: S2, X10, D11, R6, D4, D25, D26
 * Plan: ../../../docs/plans/runtime-target-design.md#execution-rules
 */
import { Schema } from "effect";
import type { AnyCapability } from "../capabilities/capability.ts";
import {
  deepFreeze,
  proposalProblems,
  rulesOf,
  type Design,
  type DesignEvent,
  type DesignRules,
  type Frozen,
} from "../designs/api/design.ts";
import type { MoveOf, ProposalOf } from "../designs/api/proposal.ts";
import type { SpeechSource } from "../executions/contract/moves.ts";
import { viewProblems, type View } from "../executions/contract/view.ts";
import type { LifecycleLimits } from "../lifecycle/lifecycle.ts";

export type FaultStage = "start" | "on" | "view" | "declarations";

export type DesignFault = Readonly<{ stage: FaultStage; message: string }>;

export type Guarded<Value> =
  | Readonly<{ ok: true; value: Value }>
  | Readonly<{ ok: false; fault: DesignFault }>;

/** A move as the host hands it on: any design's, its source and timer body opaque to run/. */
export type HostMove = MoveOf<SpeechSource, unknown>;

export type DesignAnswer = Readonly<{ host: DesignHost; proposal: ProposalOf<HostMove> }>;

/** A Design and its private state, as one immutable value: hand it an event, get the next one. */
export interface DesignHost {
  readonly name: string;
  /** The current view, already checked against the base view and the required fields. */
  readonly view: View;
  on(event: DesignEvent<unknown>): Guarded<DesignAnswer>;
}

export type HostedDesign = Readonly<{
  host: DesignHost;
  opening: readonly HostMove[];
  limits: LifecycleLimits;
}>;

/** A Design that faulted while it was created, with its limits when its declarations held. */
export type HostingFault = Readonly<{ fault: DesignFault; limits: LifecycleLimits | null }>;

export type Hosting =
  | Readonly<{ ok: true; value: HostedDesign }>
  | Readonly<{ ok: false; failure: HostingFault }>;

/** Creates the Design with the Run: its first state, opening moves, first view and limits. */
export function hostDesign<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  frozen: Frozen<Input>,
): Hosting {
  deepFreeze(frozen);
  const limits = guard("declarations", () => declaredLimits(design, frozen));

  if (!limits.ok) return { ok: false, failure: { fault: limits.fault, limits: null } };

  const failed = (fault: DesignFault): Hosting => ({
    ok: false,
    failure: { fault, limits: limits.value },
  });

  const rules = rulesOf(design.declarations);
  const started = guard("start", () => design.start(frozen));

  if (!started.ok) return failed(started.fault);
  const opening = checked("start", { kind: "moves", moves: started.value.opening }, rules);

  if (!opening.ok) return failed(opening.fault);
  const view = checkedView(design, started.value.state, frozen, rules);

  if (!view.ok) return failed(view.fault);

  return {
    ok: true,
    value: {
      host: hostOf(design, started.value.state, frozen, view.value, rules),
      opening: started.value.opening,
      limits: limits.value,
    },
  };
}

function hostOf<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  state: State,
  input: Frozen<Input>,
  view: View,
  rules: DesignRules,
): DesignHost {
  const isTimer = Schema.is(design.declarations.timers);

  return {
    name: design.name,
    view,
    on(event) {
      const step = guard("on", () => {
        if (event.kind !== "timer_fired") return design.on(state, event, input);
        const body = event.timer.body;

        if (!isTimer(body)) throw new Error("a timer body not of the design's timer type");

        return design.on(state, { ...event, timer: { ...event.timer, body } }, input);
      });

      if (!step.ok) return step;
      const proposal = checked("on", step.value.proposal, rules);

      if (!proposal.ok) return proposal;
      const next = checkedView(design, step.value.state, input, rules);

      if (!next.ok) return next;

      return {
        ok: true,
        value: {
          host: hostOf(design, step.value.state, input, next.value, rules),
          proposal: proposal.value,
        },
      };
    },
  };
}

function checked<M>(
  stage: FaultStage,
  proposal: ProposalOf<M>,
  rules: DesignRules,
): Guarded<ProposalOf<M>> {
  const problems = proposalProblems(proposal, rules.proposals);

  return problems.length === 0
    ? { ok: true, value: proposal }
    : { ok: false, fault: { stage, message: problems.join("; ") } };
}

function checkedView<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  state: State,
  input: Frozen<Input>,
  rules: DesignRules,
): Guarded<View> {
  const view = guard("view", () => design.view(state, input));

  if (!view.ok) return view;
  const problems = viewProblems(view.value, rules.viewFields);

  return problems.length === 0
    ? view
    : { ok: false, fault: { stage: "view", message: problems.join("; ") } };
}

function declaredLimits<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  input: Frozen<Input>,
): LifecycleLimits {
  const timeLimitMs = design.declarations.timeLimitMs(input);
  const closingAllowanceMs = design.declarations.closingAllowanceMs(input);

  if (!isDuration(timeLimitMs) || !isDuration(closingAllowanceMs))
    throw new Error("declared time limit and closing allowance must be positive durations");

  return { timeLimitMs, closingAllowanceMs };
}

function isDuration(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function guard<Value>(stage: FaultStage, call: () => Value): Guarded<Value> {
  try {
    return { ok: true, value: call() };
  } catch (error) {
    return {
      ok: false,
      fault: { stage, message: error instanceof Error ? error.message : String(error) },
    };
  }
}
