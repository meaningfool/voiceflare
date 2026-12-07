/**
 * Test support: the output-exhaustive pass harness. A scenario test claims what the Run sent out:
 * the commands, the results delivered and the writes, each kind in the order it was sent. A claim
 * takes everything of its kind sent since the last claim of that kind and returns it, and the test
 * compares it with what it expects (`expect(claims.commands()).toEqual([...])`), so an output the
 * test did not expect fails the next claim of its kind; and when the test finishes, anything sent
 * and never claimed fails it.
 *
 * Claims cover outputs and public views, never the whole stored state: a command by its label, a
 * write by the event of the pass that made it, a delivered result through a view the test
 * chooses. A private refactor that sends the same outputs keeps passing.
 *
 * Piece: run (test support)
 * Implements: none
 */
import { expect, onTestFinished } from "vitest";
import type { DeliveredResult } from "../record/result.ts";
import type { SimulatedOutput, Simulation } from "./simulation.testing.ts";

export interface Claims {
  /** Claims the commands sent since the last such claim, in order, and returns their labels. */
  commands(): readonly string[];
  /**
   * Claims the writes made since the last such claim, in order, and returns each by the event of
   * the pass that made it (`start` for the Run's creation).
   */
  writes(): readonly string[];
  /** Claims the results delivered since the last such claim, in order, and returns a view of each. */
  deliveries<View>(view: (result: DeliveredResult) => View): readonly View[];
  /** What was sent and not claimed yet, without claiming it: empty once everything is claimed. */
  unclaimed(): readonly string[];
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

const allKinds: readonly Kind[] = ["write", "command", "delivery"];

/**
 * Starts claiming the Run's outputs, from its creation on; each command is claimed by the label
 * `label` gives it. A test claims every kind of output unless it names the kinds it claims
 * (`kinds`). When the test finishes, everything of those kinds sent must have been claimed.
 */
export function claim<Raw, Command>(
  sim: Simulation<Raw, Command>,
  label: (command: Command) => string,
  kinds: readonly Kind[] = allKinds,
): Claims {
  const claimed = { write: 0, command: 0, delivery: 0 } satisfies Record<Kind, number>;

  const fresh = <K extends Kind>(kind: K) => {
    if (!kinds.includes(kind)) throw new Error(`This test does not claim ${kind} outputs`);

    const all = sim
      .outputs()
      .filter(
        (output): output is Extract<SimulatedOutput<Command>, { kind: K }> => output.kind === kind,
      );

    const taken = all.slice(claimed[kind]);
    claimed[kind] = all.length;

    return taken;
  };

  const claims: Claims = {
    commands: () => fresh("command").map(({ command }) => label(command)),
    writes: () => fresh("write").map(({ source }) => String(source)),
    deliveries: (view) => fresh("delivery").map(({ result }) => view(result)),
    unclaimed: () =>
      kinds.flatMap((kind) => {
        const all = sim.outputs().filter((output) => output.kind === kind);

        return all.slice(claimed[kind]).map((output) => describe(output, label));
      }),
  };

  // A test that already failed keeps its own failure: what it left unclaimed is not held against
  // it.
  onTestFinished(({ task }) => {
    const left = task.result?.state === "fail" ? [] : claims.unclaimed();

    expect(left, "outputs sent and never claimed").toEqual([]);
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
    case "delivery":
      return `delivery ${output.result.outcome}/${output.result.endReason}`;
  }
}
