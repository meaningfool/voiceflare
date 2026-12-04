/**
 * Test support: the output-exhaustive pass harness. A scenario test claims what the Run sent out:
 * the commands, the task operations, the results delivered and the writes, each kind in the
 * order it was sent. A claim takes everything of its kind sent since the last claim of that kind
 * and compares it with what the test expects, so an output the test did not expect fails the
 * next claim of its kind; and when the test finishes, anything sent and never claimed fails it.
 *
 * Claims cover outputs and public views, never the whole stored state: a command by its label, a
 * write by the event of the pass that made it, a delivered result through a view the test
 * chooses. A private refactor that sends the same outputs keeps passing.
 *
 * Piece: run (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#rules
 */
import assert from "node:assert/strict";
import { onTestFinished } from "vitest";
import type { DeliveredResult } from "../record/result.ts";
import type { TaskOperation } from "../tasks/runner.ts";
import type { SimulatedOutput, Simulation } from "./simulation.testing.ts";

export interface Claims {
  /** Claims the commands sent since the last such claim, in order, by their labels. */
  commands(expected: readonly string[]): void;
  /**
   * Claims the writes made since the last such claim, in order, each by the event of the pass
   * that made it (`start` for the Run's creation).
   */
  writes(expected: readonly string[]): void;
  /** Claims the task operations sent since the last such claim, in order. */
  tasks(expected: readonly TaskOperation[]): void;
  /** Claims the results delivered since the last such claim, in order, through a view of each. */
  deliveries<View>(view: (result: DeliveredResult) => View, expected: readonly View[]): void;
  /** Fails if anything sent has not been claimed yet. */
  done(): void;
}

/** A delivered result's outcome, end reason and warnings: the view most delivery claims take. */
export function summary({ outcome, endReason, warnings }: DeliveredResult) {
  return { outcome, endReason, warnings };
}

/** The same expected output `count` times, as when every pass of one kind of event writes. */
export function repeated<Item>(item: Item, count: number): readonly Item[] {
  return Array.from({ length: count }, () => item);
}

type Kind = SimulatedOutput<unknown>["kind"];

const kinds: readonly Kind[] = ["write", "command", "task", "delivery"];

/**
 * Starts claiming the Run's outputs, from its creation on; each command is claimed by the label
 * `label` gives it. When the test finishes, everything sent must have been claimed.
 */
export function claim<Raw, Command>(
  sim: Simulation<Raw, Command>,
  label: (command: Command) => string,
): Claims {
  const claimed = { write: 0, command: 0, task: 0, delivery: 0 } satisfies Record<Kind, number>;

  const unclaimed = <K extends Kind>(kind: K) => {
    const all = sim
      .outputs()
      .filter(
        (output): output is Extract<SimulatedOutput<Command>, { kind: K }> => output.kind === kind,
      );

    const fresh = all.slice(claimed[kind]);
    claimed[kind] = all.length;

    return fresh;
  };

  const claims: Claims = {
    commands(expected) {
      assert.deepEqual(
        unclaimed("command").map(({ command }) => label(command)),
        expected,
        "the commands sent since the last claim",
      );
    },
    writes(expected) {
      assert.deepEqual(
        unclaimed("write").map(({ source }) => String(source)),
        expected,
        "the writes since the last claim, by the event of their pass",
      );
    },
    tasks(expected) {
      assert.deepEqual(
        unclaimed("task").map(({ operation }) => operation),
        expected,
        "the task operations sent since the last claim",
      );
    },
    deliveries(view, expected) {
      assert.deepEqual(
        unclaimed("delivery").map(({ result }) => view(result)),
        expected,
        "the results delivered since the last claim",
      );
    },
    done() {
      const left = kinds.flatMap((kind) => {
        const all = sim.outputs().filter((output) => output.kind === kind);

        return all.slice(claimed[kind]).map((output) => describe(output, label));
      });

      assert.deepEqual(left, [], "outputs sent and never claimed");
    },
  };

  onTestFinished(({ task }) => {
    // A test that already failed keeps its own failure.
    if (task.result?.state !== "fail") claims.done();
  });

  return claims;
}

function describe<Command>(
  output: SimulatedOutput<Command>,
  label: (command: Command) => string,
): string {
  switch (output.kind) {
    case "write":
      return `write in the ${String(output.source)} pass`;
    case "command":
      return `command ${label(output.command)}`;
    case "task":
      return `task ${output.operation.kind} ${output.operation.taskId}`;
    case "delivery":
      return `delivery ${output.result.outcome}/${output.result.endReason}`;
  }
}
