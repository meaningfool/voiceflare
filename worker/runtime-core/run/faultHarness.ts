/**
 * The fault harness, and the Design's host in memory (S2). Every call into custom code is
 * guarded: an exception from `start`, `on`, `view` or the declarations, a proposal or opening
 * moves outside the closed lists (including a timer body not of the design's timer type, a
 * timer of no finite length, or an observation from a design that does not declare `observe`), a
 * view that fails the strict view schema, or a turn decision outside its closed record, is a
 * fault, and a fault fails the Run in the same pass. A turn decision that holds goes with the
 * proposal, for the host to log. The input is the value the Run parsed from the design's contract, frozen once; the same
 * read-only value is passed to every call. The Design's state and its type parameters
 * are held in a closure, so nothing outside the Design can read them; the host is an
 * immutable value. The clock hands a design timer back unchanged; the host checks it against the
 * design's timer type before the design matches it.
 *
 * Piece: run
 * Implements: S2
 */
import { Schema } from "effect";
import {
  deepFreeze,
  proposalProblems,
  rulesOf,
  viewProblems,
  type Design,
  type DesignEvent,
  type Frozen,
} from "../designs/api/design.ts";
import { decisionProblems, type Decision } from "../designs/api/decision.ts";
import type { MoveOf, ProposalOf, ProposalRules } from "../designs/api/proposal.ts";
import type { View } from "../executions/contract/view.ts";
import type { DeclaredLimits } from "../lifecycle/lifecycle.ts";

type FaultStage = "start" | "on" | "view" | "declarations";

export type DesignFault = Readonly<{ stage: FaultStage; message: string }>;

type Guarded<Value> =
  | Readonly<{ ok: true; value: Value }>
  | Readonly<{ ok: false; fault: DesignFault }>;

/** A move as the host hands it on: any design's, its timer body opaque to run/. */
export type HostMove = MoveOf<unknown>;

type DesignAnswer = Readonly<{
  host: DesignHost;
  proposal: ProposalOf<HostMove>;
  /** The turn decision the design made on the event, checked; null when it made none. */
  decision: Decision | null;
}>;

/** A Design and its private state, as one immutable value: hand it an event, get the next one. */
export interface DesignHost {
  readonly name: string;
  /** The current view, already checked against the strict view schema. */
  readonly view: View;
  on(event: DesignEvent<unknown>): Guarded<DesignAnswer>;
}

type HostedDesign = Readonly<{
  host: DesignHost;
  opening: readonly HostMove[];
  limits: DeclaredLimits;
}>;

/** A Design that faulted while it was created, with its limits when its declarations held. */
type HostingFault = Readonly<{ fault: DesignFault; limits: DeclaredLimits | null }>;

export type Hosting =
  | Readonly<{ ok: true; value: HostedDesign }>
  | Readonly<{ ok: false; failure: HostingFault }>;

/** Creates the Design with the Run: its first state, opening moves, first view and limits. */
export function hostDesign<State, Input, Timer>(
  design: Design<State, Input, Timer>,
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
  const view = checkedView(design, started.value.state, frozen);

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

function hostOf<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  state: State,
  input: Frozen<Input>,
  view: View,
  rules: ProposalRules,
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
      const decision = checkedDecision(step.value.decision ?? null);

      if (!decision.ok) return decision;
      const next = checkedView(design, step.value.state, input);

      if (!next.ok) return next;

      return {
        ok: true,
        value: {
          host: hostOf(design, step.value.state, input, next.value, rules),
          proposal: proposal.value,
          decision: decision.value,
        },
      };
    },
  };
}

function checked<M>(
  stage: FaultStage,
  proposal: ProposalOf<M>,
  rules: ProposalRules,
): Guarded<ProposalOf<M>> {
  const problems = proposalProblems(proposal, rules);

  return problems.length === 0
    ? { ok: true, value: proposal }
    : { ok: false, fault: { stage, message: problems.join("; ") } };
}

function checkedDecision(decision: Decision | null): Guarded<Decision | null> {
  if (decision === null) return { ok: true, value: null };
  const problems = decisionProblems(decision);

  return problems.length === 0
    ? { ok: true, value: decision }
    : { ok: false, fault: { stage: "on", message: problems.join("; ") } };
}

function checkedView<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  state: State,
  input: Frozen<Input>,
): Guarded<View> {
  const view = guard("view", () => design.view(state, input));

  if (!view.ok) return view;
  const problems = viewProblems(view.value);

  return problems.length === 0
    ? view
    : { ok: false, fault: { stage: "view", message: problems.join("; ") } };
}

function declaredLimits<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  input: Frozen<Input>,
): DeclaredLimits {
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
