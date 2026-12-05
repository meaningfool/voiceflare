import { it } from "@effect/vitest";
import { Effect } from "effect";
import { falsify, invariants, pairings, type Invariant } from "./histories.testing.ts";

/**
 * Checks the invariant over generated histories on every design and every execution it applies
 * to, and fails with each pairing's shrunk counterexample. Runs are seeded, so a failure
 * reproduces.
 */
function holds(ids: Invariant["ids"]) {
  return Effect.gen(function* () {
    const invariant = invariants.find((candidate) => candidate.ids === ids);

    if (invariant === undefined) throw new Error(`no invariant ${ids}`);

    const checked = pairings.filter(
      ({ execution }) =>
        invariant.executions === undefined || invariant.executions.includes(execution),
    );

    const found = yield* Effect.forEach(checked, (pairing) =>
      falsify(pairing, invariant, { runs: 100, seed: 1087 }),
    );

    const failures = found.filter((failure) => failure !== null);

    if (failures.length > 0) throw new Error(failures.join("\n\n"));
  });
}

it.effect(
  "D12 · R8 · over generated histories on every design and execution, every Run has one outcome and one end reason from the delivered lists, set once and kept, and every delivery carries them",
  () => holds("D12 · R8"),
  15_000,
);

it.effect(
  "D23 · over generated histories on every design and execution, the phase only moves forward through starting, live, closing, ending, ended and delivered",
  () => holds("D23"),
  15_000,
);

it.effect(
  "D14 · D21 · over generated histories on every design and execution, a restart is handled first and ends the Run, as runtime_failed unless closing had set the reason, and no decided step runs after it",
  () => holds("D14 · D21"),
  15_000,
);

it.effect(
  "X4 · Realtime · over generated histories on every design, every tool call while live or closing is answered before the next reply",
  () => holds("X4"),
  15_000,
);

it.effect(
  "D26 · over generated histories on every design and execution, at most one Lifecycle timer of each type is armed, and its id is its type",
  () => holds("D26"),
  15_000,
);

it.effect(
  "R2 · over generated histories on every design and execution, a pass that changed stored state writes it once, before its commands; one that did not writes nothing",
  () => holds("R2"),
  15_000,
);

it.effect(
  "D27 · over generated histories on every design and execution, the frozen result is delivered unchanged and settles as delivered, blocked or expired within 30 s",
  () => holds("D27"),
  15_000,
);
