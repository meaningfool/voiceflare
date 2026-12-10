import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import { coreInvariants } from "./histories/coreInvariants.testing.ts";
import {
  realtimeCoverage,
  realtimeHistories,
  realtimeInvariants,
  realtimePairings,
  type RealtimeObserved,
} from "./histories/realtime.testing.ts";
import {
  falsify,
  fedVariants,
  historiesWithout,
  uncovered,
  type Invariant,
} from "./histories/runner.testing.ts";

/** The fuzz runs: seeded, so a failure reproduces. */
const runs = { runs: 100, seed: 1087 };

/**
 * The fuzz runs for Ending's cutoff, which about one history in thirty reaches, fewer of them with
 * every operation answered: five times as many histories are checked.
 */
const cutoffRuns = { ...runs, runs: 500 };

/**
 * Checks the invariant over generated histories on every design Realtime runs, and fails with
 * each pairing's shrunk counterexample. Runs are seeded, so a failure reproduces.
 */
function holdsOnRealtime(invariant: Invariant<RealtimeObserved>, options = runs) {
  return Effect.gen(function* () {
    const found = yield* Effect.forEach(realtimePairings, (pairing) =>
      falsify(realtimeHistories, pairing, invariant, options),
    );

    expect(found.filter((failure) => failure !== null)).toEqual([]);
  });
}

/** The variants of the raw messages the histories fed, over every pairing on Realtime. */
function fedOnRealtime(generated = realtimeHistories) {
  return Effect.forEach(realtimePairings, (pairing) => fedVariants(generated, pairing, runs)).pipe(
    Effect.map((fed) => fed.flatMap((variants) => [...variants])),
  );
}

it.effect(
  "single_terminal_outcome · Invariant 6 · over generated histories on every design and execution, every Run has one outcome and one end reason from the delivered lists, set once and kept, and every delivery carries them",
  () => holdsOnRealtime(coreInvariants.single_terminal_outcome),
);

it.effect(
  "monotonic_phases · Invariant 6 · over generated histories on every design and execution, the phase only moves forward through starting, live, closing, ending, ended and delivered",
  () => holdsOnRealtime(coreInvariants.monotonic_phases),
);

it.effect(
  "restart_ends_run · Invariant 4 · over generated histories on every design and execution, a restart is handled first and ends the Run, as runtime_failed unless closing had set the reason, and no decided step runs after it",
  () => holdsOnRealtime(coreInvariants.restart_ends_run),
);

it.effect(
  "tool_calls_answered_before_reply · Realtime · over generated histories on every design, every tool call while live or closing is answered before the next reply",
  () => holdsOnRealtime(realtimeInvariants.tool_calls_answered_before_reply),
);

it.effect(
  "unique_typed_timers · Invariant 7 · over generated histories on every design and execution, at most one Lifecycle timer of each type is armed, and its id is its type",
  () => holdsOnRealtime(coreInvariants.unique_typed_timers),
);

it.effect(
  "write_before_commands · Invariant 3 · over generated histories on every design and execution, a pass that changed stored state writes it once, before its commands; one that did not writes nothing",
  () => holdsOnRealtime(coreInvariants.write_before_commands),
);

it.effect(
  "delivery_settles_within_limit · Invariant 9 · over generated histories on every design and execution, the frozen result is delivered unchanged and settles as delivered, blocked or expired within 30 s",
  () => holdsOnRealtime(coreInvariants.delivery_settles_within_limit),
);

it.effect(
  "interruption_enforcement · Invariant 8 · Realtime · over generated histories on every design, with interruption allowed and not, no session lets OpenAI interrupt a reply; not allowed, speech over the agent while live is no turn: the Runtime cuts nothing for it, its commit is filed ignored, the Design never hears it and no reply to it is heard; allowed, it counts and cuts the reply playing",
  () => holdsOnRealtime(realtimeInvariants.interruption_enforcement),
);

it.effect(
  "provider_cut_recorded · Invariant 8 · Realtime · over generated histories on every design, when OpenAI cuts the reply playing on its own while live or closing, as its WebRTC call does on hearing speech, the Record marks that reply cut with the text it had produced by then",
  () => holdsOnRealtime(realtimeInvariants.provider_cut_recorded),
);

it.effect(
  "ending_waits_only_for_openai · Realtime · over generated histories on every design, an Ending that runs to its 10 s cutoff still waited then for an answer OpenAI had not given to a command sent since the Runtime last started, or for a transcript it could still deliver",
  () => holdsOnRealtime(realtimeInvariants.ending_waits_only_for_openai, cutoffRuns),
);

it.effect(
  "closing_rules_and_cap · Invariant 6 · over generated histories on every design and execution, a closing cuts no agent output, asks for no reply without a farewell and at most one with one, and ends within its declared cap, or at once when the Runtime runs again after being down past it",
  () => holdsOnRealtime(coreInvariants.closing_rules_and_cap),
);

it.effect(
  "the histories feed every variant of every message type the Realtime drivers deliver at least once, over the seeded runs on every pairing",
  () =>
    Effect.gen(function* () {
      expect(uncovered(realtimeCoverage, yield* fedOnRealtime())).toEqual({
        missing: [],
        unexpected: [],
      });
    }),
);

it.effect(
  "histories without the action that feeds a message type leave that type unfed, which fails the coverage",
  () =>
    Effect.gen(function* () {
      const fed = yield* fedOnRealtime(historiesWithout(realtimeHistories, "side_error"));

      expect(uncovered(realtimeCoverage, fed)).toEqual({ missing: ["side.error"], unexpected: [] });
    }),
);
