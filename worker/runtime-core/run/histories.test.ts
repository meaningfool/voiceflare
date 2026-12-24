import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import {
  cascadeCoverage,
  cascadeHistories,
  cascadeInvariants,
  cascadePairings,
  orderedStepsHistories,
  orderedStepsPairings,
  type CascadeObserved,
} from "./histories/cascade.testing.ts";
import { coreInvariants } from "./histories/coreInvariants.testing.ts";
import {
  geminiCoverage,
  geminiHistories,
  geminiInvariants,
  geminiPairings,
  type GeminiObserved,
} from "./histories/geminiLive.testing.ts";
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
  type Histories,
  type Invariant,
  type Pairing,
  type Runs,
} from "./histories/runner.testing.ts";

/**
 * How deep the oracle runs. `pnpm check` runs it at a committed depth and seed, so that it gives
 * the same answer on every run; the deep oracle (`pnpm test:oracle:deep`) sets more runs and a
 * seed of its own through `ORACLE_RUNS` and `ORACLE_SEED`, which it prints so a failure reproduces.
 */
const Depth = Schema.Struct({
  ORACLE_RUNS: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
  ),
  ORACLE_SEED: Schema.optional(Schema.NumberFromString.check(Schema.isInt())),
});

const depth = Schema.decodeSync(Depth)({
  ORACLE_RUNS: process.env["ORACLE_RUNS"],
  ORACLE_SEED: process.env["ORACLE_SEED"],
});

/** The fuzz runs: seeded, so a failure reproduces. */
const runs = { runs: depth.ORACLE_RUNS ?? 300, seed: depth.ORACLE_SEED ?? 1087 };

/** Checks the invariant over generated histories on every pairing, and fails with each shrunk counterexample. */
function holdsOver<ExecAction extends Readonly<{ kind: string }>, Answers, Observed>(
  generated: Histories<ExecAction, Answers>,
  pairings: readonly Pairing<ExecAction, Answers, Observed>[],
  invariant: Invariant<Observed>,
  options: Runs = runs,
) {
  return Effect.gen(function* () {
    const found = yield* Effect.forEach(pairings, (pairing) =>
      falsify(generated, pairing, invariant, options),
    );

    expect(found.filter((failure) => failure !== null)).toEqual([]);
  });
}

/**
 * Each invariant every execution keeps, with the runtime invariant it checks and its depth, in
 * runs: Ending's cutoff, which about one history in thirty reaches, fewer of them with nothing
 * owed, is checked over five times as many histories, in five parts.
 */
const everyExecution = [
  ["single_terminal_outcome", "Invariant 6", 1],
  ["monotonic_phases", "Invariant 6", 1],
  ["restart_ends_run", "Invariant 4", 1],
  ["unique_typed_timers", "Invariant 7", 1],
  ["write_before_commands", "Invariant 3", 1],
  ["delivery_settles_within_limit", "Invariant 9", 1],
  ["closing_rules_and_cap", "Invariant 6", 1],
  ["ending_waits_only_for_provider", "Invariant 6", 5],
  ["played_at_playhead_end", "Invariant 6", 1],
] as const;

/**
 * The cases of the invariants every execution keeps on an execution's pairings: one test per
 * invariant, pairing and part, so that each checks one design over the runs' worth of histories
 * and stays well within Vitest's 5 s, whatever loads the processors beside it. An invariant's
 * parts generate the same histories, in the same order, and each checks its own share of them.
 */
function everyExecutionCases<ExecAction extends Readonly<{ kind: string }>, Answers, Observed>(
  pairings: readonly Pairing<ExecAction, Answers, Observed>[],
) {
  return everyExecution.flatMap(([name, invariant, count]) =>
    pairings.flatMap((pairing) =>
      Array.from({ length: count }, (_, index) => {
        const where =
          count === 1
            ? pairing.design
            : `${pairing.design} · part ${String(index + 1)} of ${String(count)}`;
        const options: Runs =
          count === 1 ? runs : { ...runs, runs: runs.runs * count, part: { index, count } };

        return [name, invariant, where, pairing, options] as const;
      }),
    ),
  );
}

it.effect.each(everyExecutionCases(realtimePairings))(
  "%s · %s · Realtime · %s · over generated histories, the invariant every execution keeps holds",
  ([name, , , pairing, options]) =>
    holdsOver(realtimeHistories, [pairing], coreInvariants[name], options),
);

it.effect.each(everyExecutionCases(geminiPairings))(
  "%s · %s · Gemini Live · %s · over generated histories, the invariant every execution keeps holds",
  ([name, , , pairing, options]) =>
    holdsOver(geminiHistories, [pairing], coreInvariants[name], options),
);

it.effect.each(everyExecutionCases(cascadePairings))(
  "%s · %s · Cascade · %s · over generated histories, the invariant every execution keeps holds",
  ([name, , , pairing, options]) =>
    holdsOver(cascadeHistories, [pairing], coreInvariants[name], options),
);

// Ordered steps on Cascade, over histories of its own.
it.effect.each(everyExecutionCases(orderedStepsPairings))(
  "%s · %s · Cascade · %s · over generated histories, the invariant every execution keeps holds",
  ([name, , , pairing, options]) =>
    holdsOver(orderedStepsHistories, [pairing], coreInvariants[name], options),
);

// Realtime: its own invariants.

function holdsOnRealtime(invariant: Invariant<RealtimeObserved>) {
  return holdsOver(realtimeHistories, realtimePairings, invariant);
}

/** The variants of the raw messages the histories fed, over every pairing on Realtime. */
function fedOnRealtime(generated = realtimeHistories) {
  return Effect.forEach(realtimePairings, (pairing) => fedVariants(generated, pairing, runs)).pipe(
    Effect.map((fed) => fed.flatMap((variants) => [...variants])),
  );
}

it.effect(
  "tool_calls_answered_before_reply · Realtime · over generated histories on every design, every tool call while live or closing is answered before the next reply",
  () => holdsOnRealtime(realtimeInvariants.tool_calls_answered_before_reply),
);

it.effect(
  "interruption_enforcement · Invariant 8 · Realtime · over generated histories on every design, with interruption allowed and not, no session lets OpenAI interrupt a reply; not allowed, speech over the agent while live is no turn: the Runtime cuts nothing for it, its commit is filed ignored, the Design never hears it and no reply to it is heard; allowed, it counts and cuts the reply playing",
  () => holdsOnRealtime(realtimeInvariants.interruption_enforcement),
);

it.effect(
  "provider_cut_recorded · Invariant 8 · Realtime · over generated histories on every design, when OpenAI cuts the reply playing on its own while live or closing, as its WebRTC call does on hearing speech, the Record marks that reply cut with the text it had produced by then",
  () => holdsOnRealtime(realtimeInvariants.provider_cut_recorded),
);

/**
 * The deep oracle's counterexample on seed 1190683688 (#189). Speech over the reply playing, with
 * interruption allowed, has the Runtime clear the audio while live; OpenAI has already cut that
 * reply on its own, and the clear reaches it once the next reply plays and calls `finish`, so it
 * cuts that reply after the closing began. The closing sent nothing that cut it, and the clear was
 * sent for the reply that played then.
 */
const liveClearReachedOnceClosing: Parameters<(typeof realtimePairings)[number]["run"]>[0] = {
  opening: "live",
  actions: [
    { kind: "turn_end", transcript: "none" },
    { kind: "produce" },
    { kind: "speech", cut: "cleared_and_truncated" },
    { kind: "abandon", status: "incomplete" },
    { kind: "produce" },
    { kind: "call", tool: "finish" },
  ],
  ending: { act: "none", at: "closing" },
  settle: [],
  answers: { hangUp: "ok", inputClosing: "acknowledged" },
};

it("closing_rules_and_cap · Invariant 6 · Realtime · a clear the Runtime sent while live that reaches OpenAI once the closing began cuts the reply then playing, and the closing is not the one that cut it", () => {
  const allowed = realtimePairings.find(
    ({ design }) => design === "Provider-led with farewell, interruption allowed",
  );
  const trace = allowed?.run(liveClearReachedOnceClosing);

  expect(
    trace?.commandedCuts.map(({ replyId, playingWhenSent }) => ({ replyId, playingWhenSent })),
  ).toEqual([{ replyId: "resp-2", playingWhenSent: "resp-1" }]);
  expect(
    trace?.final.record.transcript.find(
      (entry) => entry.role === "agent" && entry.outputId === "resp-2",
    ),
  ).toMatchObject({ cut: true });
  expect(trace && coreInvariants.closing_rules_and_cap.check(trace)).toBeNull();
});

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

// Gemini Live: its own invariants.

function holdsOnGemini(invariant: Invariant<GeminiObserved>) {
  return holdsOver(geminiHistories, geminiPairings, invariant);
}

function fedOnGemini(generated = geminiHistories) {
  return Effect.forEach(geminiPairings, (pairing) => fedVariants(generated, pairing, runs)).pipe(
    Effect.map((fed) => fed.flatMap((variants) => [...variants])),
  );
}

it.effect(
  "tool_calls_answered_before_prompt · Gemini Live · over generated histories on every design, every tool call while live or closing is answered before the next prompt",
  () => holdsOnGemini(geminiInvariants.tool_calls_answered_before_prompt),
);

it.effect(
  "tools_follow_opening · Gemini Live · over generated histories on every design, Gemini gets its tools once, while live, never before the opening is over, and by the time speech that counts starts",
  () => holdsOnGemini(geminiInvariants.tools_follow_opening),
);

it.effect(
  "offered_finish_closes · Gemini Live · over generated histories on every design, a finish call while live from a turn the page plays closes the Run",
  () => holdsOnGemini(geminiInvariants.offered_finish_closes),
);

it.effect(
  "interruption_enforcement · Invariant 8 · Gemini Live · over generated histories on every design, with interruption allowed and not: allowed, speech over the agent counts and clears the output playing; not allowed, the Runtime clears nothing for speech, and speech over Gemini's open turn is filed ignored and never heard by the Design",
  () => holdsOnGemini(geminiInvariants.interruption_enforcement),
);

it.effect(
  "provider_cut_recorded · Invariant 8 · Gemini Live · over generated histories on every design, a turn Gemini cuts on its own while live or closing is filed cut",
  () => holdsOnGemini(geminiInvariants.provider_cut_recorded),
);

it.effect(
  "the histories feed every message type the Gemini Live driver delivers at least once, over the seeded runs on every pairing",
  () =>
    Effect.gen(function* () {
      expect(uncovered(geminiCoverage, yield* fedOnGemini())).toEqual({
        missing: [],
        unexpected: [],
      });
    }),
);

it.effect(
  "Gemini Live histories without the action that feeds a message type leave that type unfed, which fails the coverage",
  () =>
    Effect.gen(function* () {
      const fed = yield* fedOnGemini(historiesWithout(geminiHistories, "call"));

      expect(uncovered(geminiCoverage, fed)).toEqual({
        missing: ["model.tool_call"],
        unexpected: [],
      });
    }),
);

// Cascade: its own invariants.

function holdsOnCascade(invariant: Invariant<CascadeObserved>) {
  return holdsOver(cascadeHistories, cascadePairings, invariant);
}

function fedOnCascade(generated = cascadeHistories, pairings = cascadePairings) {
  return Effect.forEach(pairings, (pairing) => fedVariants(generated, pairing, runs)).pipe(
    Effect.map((fed) => fed.flatMap((variants) => [...variants])),
  );
}

/** The variants fed over every pairing on Cascade: provider-led's histories and ordered steps'. */
function fedOnEveryCascadePairing(generated = cascadeHistories) {
  return Effect.all([
    fedOnCascade(generated),
    fedOnCascade(orderedStepsHistories, orderedStepsPairings),
  ]).pipe(Effect.map(([providerLed, ordered]) => [...providerLed, ...ordered]));
}

it.effect(
  "interruption_enforcement · Invariant 8 · Cascade · over generated histories on every design, with interruption allowed and not: allowed, speech over the agent counts and cuts every output playing; not allowed, the Runtime cuts nothing for speech, and speech over an output in flight is filed ignored and never heard by the Design",
  () => holdsOnCascade(cascadeInvariants.interruption_enforcement),
);

it.effect(
  "gate_opens_after_playback · Invariant 8 · Cascade · over generated histories on every design, with interruption not allowed a recognition stream opens while live only once every output asked for was cut or played to its end at least the cushion before",
  () => holdsOnCascade(cascadeInvariants.gate_opens_after_playback),
);

it.effect(
  "cut_keeps_words_heard · Invariant 8 · Cascade · over generated histories on every design, a cut output is filed with the words its speech's timestamps say played by the cut, its whole text without timestamps, and nothing before its audio started",
  () => holdsOnCascade(cascadeInvariants.cut_keeps_words_heard),
);

it.effect(
  "history_agrees_with_record · Cascade · over generated histories on every design, the conversation each reply asks the model with holds the words the Record filed, the agent's and the participant's, in order",
  () => holdsOnCascade(cascadeInvariants.history_agrees_with_record),
);

it.effect(
  "opening_offers_no_tools · Cascade · over generated histories on every design, a reply asked for before the participant said anything offers the model no tool, so it cannot end the call before it starts",
  () => holdsOnCascade(cascadeInvariants.opening_offers_no_tools),
);

it.effect(
  "offered_finish_closes · Cascade · over generated histories on every design, a finish call while live from a reply offered it, which the Runtime had not cut, closes the Run",
  () => holdsOnCascade(cascadeInvariants.offered_finish_closes),
);

it.effect(
  "the histories feed every message type the Cascade driver delivers at least once, over the seeded runs on every pairing, provider-led's and ordered steps'",
  () =>
    Effect.gen(function* () {
      expect(uncovered(cascadeCoverage, yield* fedOnEveryCascadePairing())).toEqual({
        missing: [],
        unexpected: [],
      });
    }),
);

it.effect(
  "Cascade histories without the action that feeds a message type leave that type unfed, which fails the coverage",
  () =>
    Effect.gen(function* () {
      const fed = yield* fedOnEveryCascadePairing(historiesWithout(cascadeHistories, "call"));

      expect(uncovered(cascadeCoverage, fed)).toEqual({
        missing: ["reply.tool_call"],
        unexpected: [],
      });
    }),
);

// Ordered steps on Cascade: Cascade's own invariants, and how observations stop being awaited.

function holdsOnOrderedSteps(invariant: Invariant<CascadeObserved>) {
  return holdsOver(orderedStepsHistories, orderedStepsPairings, invariant);
}

it.effect(
  "interruption_enforcement · Invariant 8 · Cascade · ordered steps · over generated histories with and without interruption: allowed, speech over the agent counts and cuts every output playing; not allowed, the Runtime cuts nothing for speech, and speech over an output in flight is filed ignored and never heard by the Design",
  () => holdsOnOrderedSteps(cascadeInvariants.interruption_enforcement),
);

it.effect(
  "gate_opens_after_playback · Invariant 8 · Cascade · ordered steps · over generated histories, with interruption not allowed a recognition stream opens while live only once every output asked for was cut or played to its end at least the cushion before",
  () => holdsOnOrderedSteps(cascadeInvariants.gate_opens_after_playback),
);

it.effect(
  "cut_keeps_words_heard · Invariant 8 · Cascade · ordered steps · over generated histories, a cut output is filed with the words its speech's timestamps say played by the cut, its whole text without timestamps, and nothing before its audio started",
  () => holdsOnOrderedSteps(cascadeInvariants.cut_keeps_words_heard),
);

it.effect(
  "history_agrees_with_record · Cascade · ordered steps · over generated histories, the conversation each reply asks with holds the words the Record filed, and each observation's the words it filed under the active step alone, the agent's and the participant's, each turn on its own, in order",
  () => holdsOnOrderedSteps(cascadeInvariants.history_agrees_with_record),
);

it.effect(
  "opening_offers_no_tools · Cascade · ordered steps · over generated histories, no reply is offered a tool before the participant said anything",
  () => holdsOnOrderedSteps(cascadeInvariants.opening_offers_no_tools),
);

it.effect(
  "speech_cancels_observation · Cascade · ordered steps · over generated histories with and without interruption, speech that counts while live cancels the observation awaited at once",
  () => holdsOnOrderedSteps(cascadeInvariants.speech_cancels_observation),
);

// Cascade's world, as the audit of #205's world fixes asked: what the Runtime holds, read from the
// commands it sent, which the fake's own lists lag until it answers them; and winding down once the
// release closed the driver.

type CascadeHistory = Parameters<(typeof cascadePairings)[number]["run"]>[0];

/** Cascade's providers as they behave when nothing goes wrong, the decision model answering. */
const steadyCascade: CascadeHistory["answers"] = {
  finalization: "settled",
  refusesReply: null,
  lost: { part: "speech_input", code: "soniox_closed_1011" },
  observing: "answers",
};

/**
 * Not allowed, the participant's first answer ends their turn, and the Runtime asks for the reply
 * and closes the recognition stream in the same pass. Speech heard before the fake answers either
 * command starts a commit the Runtime ignores, the reply being in flight; once the fake closed the
 * stream, a leak continues that commit over the reply.
 */
const speechOverAReplyJustAskedFor: CascadeHistory = {
  opening: "live",
  actions: [
    { kind: "model", words: true },
    { kind: "play", timestamps: true },
    { kind: "complete" },
    { kind: "wait", ms: 1_700 },
    { kind: "provider" },
    { kind: "speech", leak: false },
    { kind: "turn_end", words: true },
    { kind: "speech", leak: false },
    { kind: "provider" },
    { kind: "speech", leak: true },
  ],
  ending: { act: "none", at: "closing" },
  settle: [],
  answers: steadyCascade,
};

it("interruption_enforcement · Invariant 8 · Cascade · speech heard as the Runtime asks for a reply, before the fake answered it, is spoken over the agent and judged, its commit and the leak that continues it alike", () => {
  const notAllowed = cascadePairings.find(
    ({ design }) => design === "Provider-led without farewell",
  );
  const trace = notAllowed?.run(speechOverAReplyJustAskedFor);

  /** The trace as it would be had the Runtime filed input-2 as a participant turn. */
  const filedAsTurn = trace && {
    ...trace,
    final: {
      ...trace.final,
      record: {
        ...trace.final.record,
        transcript: trace.final.record.transcript.map((entry) =>
          entry.role === "participant" && entry.commitId === "input-2"
            ? { ...entry, ignored: false }
            : entry,
        ),
      },
    },
  };

  /**
   * That trace with input-2 read as the fake's lagging list had it: its start over nothing and
   * counted, and the leak that continues it over the reply, copying that.
   */
  const readLagging = filedAsTurn && {
    ...filedAsTurn,
    observed: {
      ...filedAsTurn.observed,
      speech: filedAsTurn.observed.speech.map((seen) =>
        seen.commitId === "input-2" ? { ...seen, over: seen.continued, ignored: false } : seen,
      ),
    },
  };

  const leaked =
    "input-2, spoken over the agent while live with interruption not allowed, was filed as a participant turn";

  expect(
    trace?.observed.speech.map(({ commitId, continued, over, ignored }) => ({
      commitId,
      continued,
      over,
      ignored,
    })),
  ).toEqual([
    { commitId: "input-1", continued: false, over: false, ignored: false },
    { commitId: "input-2", continued: false, over: true, ignored: true },
    { commitId: "input-2", continued: true, over: true, ignored: true },
  ]);
  expect(trace && cascadeInvariants.interruption_enforcement.check(trace)).toBeNull();
  expect(filedAsTurn && cascadeInvariants.interruption_enforcement.check(filedAsTurn)).toBe(leaked);
  expect(readLagging && cascadeInvariants.interruption_enforcement.check(readLagging)).toBe(leaked);
});

/**
 * Allowed, speech cuts the opening as it plays, and the participant's answer has the decision
 * model asked; then speech again, over nothing, cancels that observation. The fake answered none of
 * the Runtime's commands since the opening: it has not cancelled the opening yet.
 */
const speechAfterACutNotYetAnswered: CascadeHistory = {
  opening: "live",
  actions: [
    { kind: "model", words: true },
    { kind: "play", timestamps: true },
    { kind: "wait", ms: 680 },
    { kind: "speech", leak: false },
    { kind: "turn_end", words: true },
    { kind: "speech", leak: false },
  ],
  ending: { act: "none", at: "closing" },
  settle: [],
  answers: steadyCascade,
};

it("interruption_enforcement · Invariant 8 · Cascade · ordered steps · an output the Runtime cut, before the fake answered the cut, no longer plays, and speech is held to cutting each output that does", () => {
  const allowed = orderedStepsPairings.find(
    ({ design }) => design === "Ordered steps with farewell, interruption allowed",
  );
  const trace = allowed?.run(speechAfterACutNotYetAnswered);

  /** The trace as it would be had the Runtime cut another output than the opening playing. */
  const cutAnother = trace && {
    ...trace,
    observed: {
      ...trace.observed,
      speech: trace.observed.speech.map((seen) =>
        seen.commitId === "input-1" ? { ...seen, stopped: ["reply-2"] } : seen,
      ),
    },
  };

  expect(
    trace?.observed.speech.map(({ commitId, playing, stopped, cancelled }) => ({
      commitId,
      playing,
      stopped,
      cancelled,
    })),
  ).toEqual([
    { commitId: "input-1", playing: ["reply-1"], stopped: ["reply-1"], cancelled: false },
    { commitId: "input-2", playing: [], stopped: [], cancelled: true },
  ]);
  expect(trace && cascadeInvariants.interruption_enforcement.check(trace)).toBeNull();
  expect(cutAnother && cascadeInvariants.interruption_enforcement.check(cutAnother)).toBe(
    "interruption is allowed, yet input-1, spoken over reply-1 while live, had the Runtime leave it playing",
  );
});

/**
 * Not allowed, the participant's answer has the decision model asked, and a Stop ends the Run
 * before the fake answered anything since: the release closes the driver with that observation
 * unanswered, the case that hung the deep oracle on seed 1382027123 (#205).
 */
const observationUnansweredAtTheRelease: CascadeHistory = {
  opening: "live",
  actions: [
    { kind: "model", words: true },
    { kind: "play", timestamps: true },
    { kind: "complete" },
    { kind: "wait", ms: 1_700 },
    { kind: "provider" },
    { kind: "speech", leak: false },
    { kind: "turn_end", words: true },
  ],
  ending: { act: "stop", at: "now" },
  settle: ["delivered"],
  answers: steadyCascade,
};

it("Cascade · ordered steps · the release aborts the observation the decision model has not answered, so the history winds down to the Run's end with nothing of it arriving", () => {
  const notAllowed = orderedStepsPairings.find(
    ({ design }) => design === "Ordered steps without farewell",
  );
  const trace = notAllowed?.run(observationUnansweredAtTheRelease);

  expect({
    thrown: trace?.thrown,
    stuck: trace?.stuck,
    end: trace?.final.lifecycle.end?.reason,
    asked: trace?.fed.includes("observation.started"),
    answered: trace?.fed.some(
      (variant) => variant.startsWith("observation.") && variant !== "observation.started",
    ),
  }).toStrictEqual({
    thrown: null,
    stuck: false,
    end: "participant_stopped",
    asked: true,
    answered: false,
  });
});
