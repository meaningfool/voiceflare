/**
 * Test support: the Design test harness, a design run as the pure functions it is, without
 * audio, a Run or an execution (requirement 5). It parses the input with the design's contract,
 * freezes it, and checks every proposal and view the way a Run does (D11, X10), so a test sees
 * exactly what a Run would accept; it also exposes the state, which only a design's own tests may read.
 *
 * Piece: designs/api (test support)
 * Implements: none
 * Plan: ../../../../docs/plans/runtime-target-design.md#the-design-api
 */
import { Result } from "effect";
import type { InterviewExecution } from "../../../shared/contracts/runtimeStart.ts";
import {
  deepFreeze,
  rulesOf,
  viewProblems,
  type Design,
  type DesignEvent,
  type Frozen,
  type Move,
  type Proposal,
  type View,
} from "./design.ts";
import { proposalProblems } from "./proposal.ts";
import { decodeStrictly } from "./strict.ts";

export type HarnessStep<Timer> = Readonly<{
  proposal: Proposal<Timer>;
  view: View;
}>;

export interface DesignHarness<State, Timer> {
  readonly opening: readonly Move<Timer>[];
  view(): View;
  state(): State;
  /** Hands the design one event; throws when its proposal or view would fault in a Run. */
  on(event: DesignEvent<Timer>): HarnessStep<Timer>;
}

export function designHarness<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  rawInput: InterviewExecution["agentInput"],
): DesignHarness<State, Timer> {
  const input: Frozen<Input> = Result.getOrThrowWith(
    decodeStrictly(design.input.schema, rawInput, "input"),
    (problems) => new Error(problems.join("; ")),
  );

  deepFreeze(input);
  const rules = rulesOf(design.declarations);
  const started = design.start(input);
  checked(proposalProblems({ kind: "moves", moves: started.opening }, rules));
  let state = started.state;

  const view = (): View => {
    const current = design.view(state, input);
    checked(viewProblems(current));

    return current;
  };

  view();

  return {
    opening: started.opening,
    view,
    state: () => state,
    on(event) {
      const step = design.on(state, event, input);
      checked(proposalProblems(step.proposal, rules));
      state = step.state;

      return { proposal: step.proposal, view: view() };
    },
  };
}

function checked(problems: readonly string[]): void {
  if (problems.length > 0) throw new Error(problems.join("; "));
}
