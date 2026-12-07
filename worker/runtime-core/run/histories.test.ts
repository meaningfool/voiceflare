import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import {
  falsify,
  fedVariants,
  historiesWithout,
  invariants,
  pairings,
  uncovered,
  type Invariant,
} from "./histories.testing.ts";

/** The fuzz runs: seeded, so a failure reproduces. */
const runs = { runs: 100, seed: 1087 };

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

    const found = yield* Effect.forEach(checked, (pairing) => falsify(pairing, invariant, runs));

    expect(found.filter((failure) => failure !== null)).toEqual([]);
  });
}

/** The variants of the raw messages the histories fed, over every pairing. */
function fedOverPairings(generated?: Parameters<typeof fedVariants>[2]) {
  return Effect.forEach(pairings, (pairing) => fedVariants(pairing, runs, generated)).pipe(
    Effect.map((fed) => fed.flatMap((variants) => [...variants])),
  );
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

it.effect(
  "Invariant 8 · D9 · Realtime · over generated histories on every design, with interruption allowed and not, no session lets OpenAI interrupt a reply; not allowed, speech over the interviewer while live is no turn: the Runtime cuts nothing for it, its commit is filed ignored, the Design never hears it and no reply to it is heard; allowed, it counts and cuts the reply playing",
  () => holds("Invariant 8 · D9"),
);

it.effect(
  "Invariant 8 · X3 · Realtime · over generated histories on every design, when OpenAI cuts the reply playing on its own while live or closing, as its WebRTC call does on hearing speech, the Record marks that reply cut with the text it had produced by then",
  () => holds("Invariant 8 · X3"),
);

it.effect(
  "D5 · D18 · over generated histories on every design and execution, a closing cuts no interviewer output, asks for no reply without a farewell and at most one with one, and ends within its declared cap, or at once when the Runtime runs again after being down past it",
  () => holds("D5 · D18"),
);

it.effect(
  "the histories feed every variant of every message type the Realtime drivers deliver at least once, over the seeded runs on every pairing",
  () =>
    Effect.gen(function* () {
      expect(uncovered(yield* fedOverPairings())).toEqual({ missing: [], unexpected: [] });
    }),
);

it.effect(
  "histories without the action that feeds a message type leave that type unfed, which fails the coverage",
  () =>
    Effect.gen(function* () {
      const fed = yield* fedOverPairings(historiesWithout("side_error"));

      expect(uncovered(fed)).toEqual({ missing: ["side.error"], unexpected: [] });
    }),
);
