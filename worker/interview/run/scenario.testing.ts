/**
 * Test support: a Run of the fake design on the fake execution, through the simulated host,
 * with the steps tests repeat. The input's strings are placeholders, not model-facing wording.
 *
 * Piece: run (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#delivery
 */
import type { AnyCapability } from "../capabilities/capability.ts";
import {
  fakeDesign,
  type FakeBehavior,
  type FakeInput,
} from "../designs/api/fakeDesign.testing.ts";
import type { Design } from "../designs/api/design.ts";
import {
  fakeExecution,
  type FakeCommand,
  type FakeRaw,
} from "../executions/contract/fakeExecution.testing.ts";
import { simulate, type Simulation } from "./simulation.testing.ts";

export type FakeSimulation = Simulation<FakeRaw, FakeCommand>;

/** The fake's input, as plain JSON data: steps, tool wording, farewell, nudge, durations. */
export function fakeInput() {
  return {
    steps: ["<step 1>", "<step 2>"],
    toolDescription: "<tool>",
    farewell: "<farewell>",
    nudge: "<nudge>",
    timeLimitMs: 60_000,
    closingAllowanceMs: 10_000,
  };
}

export function scenario(
  behavior: Partial<FakeBehavior> = {},
  input: FakeInput = fakeInput(),
): FakeSimulation {
  return simulate({ design: fakeDesign(behavior), execution: fakeExecution, input, now: 0 });
}

export function scenarioOf<State, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, FakeInput, Caps, Timer>,
): FakeSimulation {
  return simulate({ design, execution: fakeExecution, input: fakeInput(), now: 0 });
}

/** The execution connects and browser audio is ready: the Run goes live and speaks out-1. */
export function goLive(sim: FakeSimulation): void {
  sim.raw({ type: "connected", handle: "session-1" });
  sim.send({ source: "browser", kind: "browser_audio_ready" });
}

/** Commands sent since the given count of commands. */
export function commandsSince(sim: FakeSimulation, count: number): readonly FakeCommand[] {
  return sim.commands().slice(count);
}

/**
 * Answers every Ending operation sent so far that the fake provider has not answered: done,
 * or failed for the operations named.
 */
export function settleEnding(sim: FakeSimulation, failed: readonly string[] = []): void {
  const answered = new Set<string>();

  for (;;) {
    const open = sim
      .commands()
      .filter(
        (command): command is Extract<FakeCommand, { op: "ending_operation" }> =>
          command.op === "ending_operation" && !answered.has(command.directiveId),
      );

    const [next] = open;

    if (next === undefined || sim.stored().lifecycle.phase !== "ending") return;
    answered.add(next.directiveId);
    sim.raw({
      type: "operation_done",
      directiveId: next.directiveId,
      outcome: failed.includes(next.operation) ? "failed" : "done",
    });
  }
}

/** The event kinds of the passes run so far, in order. */
export function passKinds(sim: FakeSimulation): readonly (string | null)[] {
  return sim.passes().map((pass) => pass.report.event);
}

export function lastPass(sim: FakeSimulation): ReturnType<FakeSimulation["passes"]>[number] {
  const pass = sim.passes().at(-1);

  if (pass === undefined) throw new Error("no pass has run");

  return pass;
}
