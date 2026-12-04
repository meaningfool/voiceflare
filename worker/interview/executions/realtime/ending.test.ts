import assert from "node:assert/strict";
import { test } from "vitest";
import { realtimeResultWarnings as package7Warnings } from "../../../providers/openaiRealtime/warnings.ts";
import { themesDesign } from "../../designs/api/exampleDesigns.testing.ts";
import { goodbyeDesign } from "../../designs/goodbye/design.ts";
import { originalDesign } from "../../designs/original/design.ts";
import { questionsDesign } from "../../designs/questions/design.ts";
import { timerAt } from "../../lifecycle/lifecycle.ts";
import type { DeliveredResult } from "../../record/result.ts";
import { sample } from "../../designs/api/inputSamples.testing.ts";
import { claim, repeated, summary, type Claims } from "../../run/claims.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  label,
  labelsSince,
  onRealtime,
  openingWrites,
  recorded,
  releaseCommands,
  turnWrites,
  type OpenAiFake,
  type RealtimeSimulation,
} from "../../run/realtime.testing.ts";
import { closingInstruction } from "./closing.ts";
import { readHandle } from "./handle.ts";
import { defaultRealtime } from "./performer.ts";

/** Package 7's drain checkpoint, 9 s after Ending started (`drainCheckpointPeriodMs`, until #1080). */
const drainCheckpointPeriodMs = 9_000;

const goodbye = () => onRealtime(goodbyeDesign, sample("goodbye-interview-input/v1"));
const questions = () => onRealtime(questionsDesign, sample("questions-interview-input/v1"));
const original = () => onRealtime(originalDesign, sample("original-interview-input/v1"));

const themesInput = {
  steps: ["<step 1>"],
  toolDescription: "<tool>",
  noteHeading: "<note>",
  fallbackMs: 5_000,
  timeLimitMs: 60_000,
  closingAllowanceMs: 10_000,
};

/** The Run goes live; the opening is asked for, spoken and played; the participant answers. */
function firstAnswer(sim: RealtimeSimulation, openai: OpenAiFake): void {
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  openai.turn("<answer 1>");
  openai.settle();
}

/**
 * What creating the Run and `firstAnswer` send out: the call and the opening asked for, and
 * nothing for the reply OpenAI starts at the answer's end; their writes.
 */
function claimFirstAnswer(claims: Claims): void {
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes([...openingWrites, ...turnWrites]);
}

/**
 * Ending's commands once the participant answered: OpenAI's reply to the answer is cancelled
 * before anything of it played, then the call's operations.
 */
const afterAnswerCommands = ["cancel resp-2", ...releaseCommands];

/**
 * The writes until the opening played and the participant's answer is committed, not yet
 * transcribed: the answer's item and OpenAI's reply to it report their usage as they start.
 */
const untranscribedWrites = [
  ...openingWrites,
  "participant_started_speaking",
  "usage_reported",
  "participant_turn_ended",
  "usage_reported",
];

function delivered(sim: RealtimeSimulation) {
  return sim.deliveries().map(summary);
}

/** A delivered result by how the Run ended, for claims whose test checks its warnings apart. */
function endOf({ outcome, endReason }: DeliveredResult) {
  return { outcome, endReason };
}

function storedHandle(sim: RealtimeSimulation) {
  return readHandle(sim.stored().lifecycle.executionHandle);
}

test("D22 · Realtime · the result warnings Realtime declares are package 7's Realtime warnings and the warnings package 7's Runtime gives for a session closed with an answer awaiting its transcript and for a closing reply failed after its audio began, under the same names", () => {
  // Package 7's Runtime adds session_closed_with_pending_input when the session closes with its
  // active input item set (`reconcileProviderClosureWarnings`), and post_end_output_leaked when
  // Goodbye's closing reply fails after its audio began (#1154); in the core only the Realtime
  // Performer knows that answer and that audio.
  assert.deepEqual(defaultRealtime.resultWarnings, [
    ...package7Warnings,
    "session_closed_with_pending_input",
    "post_end_output_leaked",
  ]);
});

test("R12 · Realtime · the stored handle keeps the call, whether speech is buffered, the answer committed while it still awaits its transcript and whether the side connection is open, as the Performer reports them", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  const connected = storedHandle(sim);
  const itemId = openai.startSpeaking("<answer 1>");
  const speaking = storedHandle(sim);
  openai.endTurn(itemId, null);
  const committed = storedHandle(sim);
  openai.transcribe(itemId, "<answer 1>");
  const transcribed = storedHandle(sim);
  claimFirstAnswer(claims);
  feed(sim, recorded.sideLost());
  const lost = storedHandle(sim);
  claims.commands(afterAnswerCommands);
  // The loss first reports that the usage still unreported is unknown.
  claims.writes(["usage_reported", "connection_lost"]);

  const open = { callId: "call-1", inputBuffered: false, awaitedCommit: null };
  assert.deepEqual(
    { connected, speaking, committed, transcribed },
    {
      connected: { ...open, sideConnectionOpen: true },
      speaking: { ...open, inputBuffered: true, sideConnectionOpen: true },
      committed: { ...open, awaitedCommit: itemId, sideConnectionOpen: true },
      transcribed: { ...open, sideConnectionOpen: true },
    },
  );
  // Losing the side connection while live fails the Run; the handle keeps that it closed.
  assert.equal(sim.stored().lifecycle.end?.reason, "runtime_failed");
  assert.deepEqual(lost, { ...open, sideConnectionOpen: false });
});

test("D22 · R12 · D21 · Realtime · after a restart, Ending decides from the handle's facts: buffered speech leaves the final input uncertain, an open side connection may have missed events", () => {
  const cases = (["speaking", "quiet"] as const).map((participant) => {
    const sim = questions();
    const claims = claim(sim, label);
    const openai = fakeOpenAi(sim);
    firstAnswer(sim, openai);
    claimFirstAnswer(claims);

    if (participant === "speaking") openai.startSpeaking("<half an answer>");
    claims.writes(participant === "speaking" ? ["participant_started_speaking"] : []);
    openai.loseSide();
    sim.restart();
    openai.settle();
    // Package 7's kit answers every side operation `sideband_unavailable` after a restart and
    // hangs the exact call up, once the last answer settled when speech was buffered; the
    // release reports, as it starts, the events the side connection may have missed. A restart
    // while live leaves the final input unsettled whether or not speech was buffered, as package
    // 7 warns (measured on #1148 at fd2b58f5: a restart while live with nothing heard).
    claims.commands(releaseCommands);
    claims.writes(["restart", ...repeated("ending_operation_outcome", 3)]);
    claims.deliveries(endOf, [{ outcome: "failed", endReason: "runtime_failed" }]);

    return { delivered: delivered(sim), finalInput: sim.stored().record.finalInput };
  });

  const uncertain = { outcome: "uncertain", timedOut: false, commitId: null };
  assert.deepEqual(cases, [
    {
      delivered: [
        {
          outcome: "failed",
          endReason: "runtime_failed",
          warnings: ["provider_observation_gap", "final_input_may_be_incomplete"],
        },
      ],
      finalInput: { ...uncertain, settlement: null },
    },
    {
      delivered: [
        {
          outcome: "failed",
          endReason: "runtime_failed",
          warnings: ["provider_observation_gap", "final_input_may_be_incomplete"],
        },
      ],
      finalInput: { ...uncertain, settlement: "nothing_to_settle" },
    },
  ]);
});

test("D22 · R12 · D14 · Realtime · a restart in Ending: what the playback state needed is uncertain without a warning, the rest goes again and the handle answers it, as package 7 settles it", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.speak(openai.latest(), ["<question 1, half>"]);
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  claims.commands(["cancel resp-1", "clear output ending:stop_output#1", ...releaseCommands]);
  claims.writes(["stop"]);
  openai.loseSide();
  sim.restart();
  claims.commands([
    "update ending:settle_last_answer#2.turns: -, input closed",
    "commit ending:settle_last_answer#2",
    "clear input ending:discard_later_input#2",
    "hang up call-1",
  ]);
  claims.writes(["restart"]);
  openai.settle();

  claims.writes(repeated("ending_operation_outcome", 3));
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: ["provider_observation_gap"] },
  ]);
});

test("D22 · Realtime · speech that starts after Ending's settlement closed input warns that the final input may be incomplete", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  claims.commands(afterAnswerCommands);
  claims.writes(["stop"]);
  // OpenAI has the settlement's commands but has not answered them: input is closed.
  feed(sim, recorded.speechStarted("item-late"));
  claims.commands([]);
  claims.writes(["participant_started_speaking"]);
  openai.settle();

  // The cancelled reply's end reports its usage.
  claims.writes(["usage_reported", ...repeated("ending_operation_outcome", 4)]);
  claims.deliveries(summary, [
    {
      outcome: "ended",
      endReason: "participant_stopped",
      warnings: ["final_input_may_be_incomplete"],
    },
  ]);
});

test("D22 · Realtime · a speech start that arrives again under an event id the side connection already carried, once Ending's settlement closed input, makes the final input ambiguous, as package 7 warns", () => {
  const warned = (["after", "before"] as const).map((firstHeard) => {
    const sim = questions();
    const claims = claim(sim, label);
    const openai = fakeOpenAi(sim);
    firstAnswer(sim, openai);
    claimFirstAnswer(claims);
    const late = recorded.speechStarted("item-late", "evt-late");

    if (firstHeard === "before") feed(sim, late);
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    // Speech heard before Stop leaves input buffered: the hang-up waits until the commit that
    // settles it is answered.
    const hangUpWaits = firstHeard === "before";
    claims.commands(hangUpWaits ? afterAnswerCommands.slice(0, -1) : afterAnswerCommands);
    claims.writes([...(hangUpWaits ? ["participant_started_speaking"] : []), "stop"]);

    // OpenAI has the settlement's commands but has not answered them: input is closed.
    if (firstHeard === "after") feed(sim, late);
    feed(sim, late);
    // Each start heard once input closed is filed with its warning.
    claims.commands([]);
    claims.writes(repeated("participant_started_speaking", firstHeard === "after" ? 2 : 1));
    openai.settle();
    // The cancelled reply's end reports its usage.
    claims.commands(hangUpWaits ? ["hang up call-1"] : []);
    claims.writes(["usage_reported", ...repeated("ending_operation_outcome", 4)]);
    claims.deliveries(endOf, [{ outcome: "ended", endReason: "participant_stopped" }]);

    return delivered(sim).map(({ warnings }) => warnings);
  });

  // Package 7 judges the same start again as ambiguous whether it was first received before or
  // after Ending closed input (`session.test.ts`: "warns of incomplete final input when speech
  // starts after Ending closed input").
  assert.deepEqual(warned, [
    [["final_input_may_be_incomplete", "ambiguous_final_activity"]],
    [["ambiguous_final_activity"]],
  ]);
});

test("D22 · Realtime · a side connection lost during Ending fails nothing: what it owed is uncertain, and the release is still answered by the hang-up, with its warning when it failed", () => {
  const outcomes = (["ok", "failed"] as const).map((hangup) => {
    const sim = goodbye();
    const claims = claim(sim, label);
    const openai = fakeOpenAi(sim);
    firstAnswer(sim, openai);
    claimFirstAnswer(claims);
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    claims.commands(afterAnswerCommands);
    claims.writes(["stop"]);
    // The side connection ends before OpenAI answered any of Ending's operations. The hang-up
    // was already asked for, so its close is expected, as package 7 reads a close after release.
    feed(sim, recorded.sideLost());
    claims.commands([]);
    claims.writes(repeated("ending_operation_outcome", 3));
    assert.equal(sim.stored().lifecycle.phase, "ending");
    feed(sim, recorded.hungUp(hangup));
    claims.commands([]);
    claims.writes(["ending_operation_outcome"]);
    claims.deliveries(endOf, [{ outcome: "ended", endReason: "participant_stopped" }]);

    return { delivered: delivered(sim), finalInput: sim.stored().record.finalInput };
  });

  const finalInput = {
    outcome: "uncertain",
    settlement: "nothing_to_settle",
    timedOut: false,
    commitId: null,
  };

  assert.deepEqual(outcomes, [
    {
      delivered: [{ outcome: "ended", endReason: "participant_stopped", warnings: [] }],
      finalInput,
    },
    {
      delivered: [
        {
          outcome: "ended",
          endReason: "participant_stopped",
          warnings: ["session_release_failed"],
        },
      ],
      finalInput,
    },
  ]);
});

test("D22 · Realtime · a side connection that closes before Ending, when nothing asked for it, may have missed events: the release reports it", () => {
  const sim = goodbye();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  openai.loseSide();
  feed(sim, recorded.sideLost());
  claims.commands(afterAnswerCommands);
  claims.writes(["usage_reported", "connection_lost"]);
  assert.equal(sim.stored().lifecycle.end?.reason, "runtime_failed");
  openai.settle();

  claims.commands([]);
  claims.writes(repeated("ending_operation_outcome", 4));
  // No session carried the settlement of the last answer: the final input may be incomplete, as
  // package 7's drain gives it up, after the release reported the gap (`host/completeness.test.ts`).
  claims.deliveries(summary, [
    {
      outcome: "failed",
      endReason: "runtime_failed",
      warnings: ["provider_observation_gap", "final_input_may_be_incomplete"],
    },
  ]);
});

test("D9 · X3 · Realtime · every session the Performer sends keeps interrupt_response off, through moves and the closing", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  openai.call(openai.latest(), "next_question");
  openai.settle();
  claims.commands([
    "answer call-1",
    "cancel resp-2",
    "clear output clear.resp-2",
    "update move-2.0: Sample second question instructions., held",
    "respond move-2.3",
    "update move-2.5: Sample second question instructions., automatic",
  ]);
  claims.writes(["tool_call", ...repeated("usage_reported", 2)]);
  openai.reply(openai.latest(), ["<question 2>"]);
  claims.commands([]);
  claims.writes(["output_words_produced", "usage_reported", "output_ended"]);
  sim.advance(sim.run().stored.lifecycle.limits.timeLimitMs);
  claims.commands(["update closing.0: -, input closed"]);
  claims.writes([
    ...repeated("browser_presence_report", 11),
    "timer_fired:lifecycle:TimeLimit",
    "browser_presence_report",
  ]);
  openai.settle();
  claims.commands([`respond closing.5: ${closingInstruction}\n\nThank you. Goodbye.`]);
  claims.writes(["usage_reported"]);

  const interrupts = sim.commands().flatMap((command) => {
    if (command.driver === "call")
      return command.op === "create" ? [command.session.turnDetection?.interrupt_response] : [];

    return command.event.type === "session.update"
      ? [command.event.session.audio.input.turn_detection?.interrupt_response ?? "input closed"]
      : [];
  });

  assert.deepEqual(interrupts, [false, false, false, "input closed"]);
});

test("S5 · Realtime · the Record keeps the final-input evidence: how settling the last answer came out and the commit that settled it", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  openai.startSpeaking("<last words>");
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  // The hang-up waits until the words the commit settles are transcribed.
  claims.commands([
    "cancel resp-2",
    "update ending:settle_last_answer#1.turns: -, input closed",
    "commit ending:settle_last_answer#1",
    "clear input ending:discard_later_input#1",
  ]);
  claims.writes(["participant_started_speaking", "stop"]);
  openai.settle();
  // The cancel settles; the commit reports the last words' usage and turn, their transcript
  // their usage and text; then the rest of Ending settles.
  claims.commands(["hang up call-1"]);
  claims.writes([
    "usage_reported",
    "ending_operation_outcome",
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
    "participant_text_final",
    ...repeated("ending_operation_outcome", 3),
  ]);
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);

  assert.deepEqual(sim.stored().record.finalInput, {
    outcome: "done",
    settlement: "settled",
    timedOut: false,
    commitId: "item-2",
  });
  // The last words started while the reply played, in a Run that does not allow interruption:
  // they settle the last answer and are kept, marked ignored (D9).
  assert.deepEqual(sim.deliveries()[0]?.transcript.at(-1), {
    role: "participant",
    commitId: "item-2",
    step: "question-1",
    text: "<last words>",
    ignored: true,
  });
});

type EndCause = "Stop" | "the time limit" | "a failure" | "the closing's end";

const endCauses: readonly EndCause[] = ["Stop", "the time limit", "a failure", "the closing's end"];

type IntoEnding = Readonly<{
  sim: RealtimeSimulation;
  openai: OpenAiFake;
  claims: Claims;
  itemId: string;
  /** How many commands were sent before the pass that started Ending. */
  before: number;
}>;

/** The writes of the pass that starts Ending, and of the passes before it at the same time. */
const endingStartWrites = {
  Stop: ["stop"],
  "the time limit": [...repeated("browser_presence_report", 11), "timer_fired:lifecycle:TimeLimit"],
  // The failed reply's end reports its usage first.
  "a failure": ["usage_reported", "provider_failure"],
  "the closing's end": ["timer_fired:lifecycle:MarginEnd"],
} as const satisfies Record<EndCause, readonly string[]>;

/**
 * The participant's answer is committed, OpenAI starts its reply, and Ending starts for the cause
 * before the answer's transcript arrives. A design that answers the time limit with no close, the
 * background theme tracker, ends with it (D6); Original's `finish_interview` closes with no
 * farewell, so the closing ends once the reply played and the margin passed. What the Run sent
 * until Ending started is claimed.
 */
function runFor(cause: EndCause): RealtimeSimulation {
  if (cause === "the time limit") return onRealtime(themesDesign, themesInput);

  return cause === "the closing's end" ? original() : questions();
}

function intoEnding(cause: EndCause): IntoEnding {
  const sim = runFor(cause);

  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  const itemId = openai.startSpeaking("<last answer>");
  openai.endTurn(itemId, null);
  openai.settle();
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes(untranscribedWrites);
  const reply = openai.latest();

  if (cause === "the closing's end") {
    openai.speak(reply, ["<last words>"]);
    openai.call(reply, "finish_interview");
    openai.settle();
    openai.finish(reply);
    openai.play(reply);
    claims.commands(["answer call-1", "update closing.0: -, input closed"]);
    claims.writes([
      "output_words_produced",
      "tool_call",
      "usage_reported",
      "output_ended",
      "output_played",
    ]);
  }

  const before = sim.commands().length;

  switch (cause) {
    case "Stop":
      sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
      break;
    case "the time limit":
      sim.advance((timerAt(sim.stored().lifecycle, "TimeLimit") ?? sim.now()) - sim.now());
      break;
    case "a failure":
      feed(sim, recorded.responseDone(reply, null, "failed"));
      break;
    case "the closing's end":
      sim.advance(2_000);
      break;
  }

  assert.equal(sim.stored().lifecycle.phase, "ending");
  // Settling the last answer commits nothing: the answer committed awaits its transcript (D19).
  // The reply OpenAI started is cancelled, unless it already played.
  claims.commands([
    ...(cause === "the closing's end" ? [] : ["cancel resp-2"]),
    "update ending:settle_last_answer#1.turns: -, input closed",
    "clear input ending:discard_later_input#1",
  ]);
  claims.writes(endingStartWrites[cause]);

  return { sim, openai, claims, itemId, before };
}

/**
 * The writes as OpenAI answers Ending's first commands: the cancel of the reply, when there is
 * one, whose end reports its usage, and the discard of later input settle; settling the last
 * answer still waits for its transcript.
 */
function firstAnswersWrites(cause: EndCause): readonly string[] {
  return cause === "the closing's end"
    ? ["ending_operation_outcome"]
    : ["usage_reported", ...repeated("ending_operation_outcome", 2)];
}

/** The commands Ending sent that commit the answer or hang the call up. */
function commitsAndHangUps(sim: RealtimeSimulation, before: number): readonly string[] {
  return labelsSince(sim, before).filter(
    (label) => label.startsWith("commit") || label.startsWith("hang up"),
  );
}

const endedBy = {
  Stop: { outcome: "ended", endReason: "participant_stopped" },
  "the time limit": { outcome: "ended", endReason: "timebox_reached" },
  "a failure": { outcome: "failed", endReason: "runtime_failed" },
  "the closing's end": { outcome: "ended", endReason: "agent_requested_end" },
} as const satisfies Record<EndCause, unknown>;

test("D19 · D22 · Realtime · an answer committed and not yet transcribed when Ending starts: nothing is committed, the call stays up, and its transcript puts the answer in the transcript, as package 7 waits for the answer it holds; for Stop, the time limit, a failure and the closing's end", () => {
  const outcomes = endCauses.map((cause) => {
    const { sim, openai, claims, itemId, before } = intoEnding(cause);
    openai.settle();
    // OpenAI answered every command Ending sent; only the answer's transcript is owed.
    const whileOwed = { phase: sim.stored().lifecycle.phase, sent: commitsAndHangUps(sim, before) };
    claims.commands([]);
    claims.writes(firstAnswersWrites(cause));
    openai.transcribe(itemId, "<last answer>");
    openai.settle();
    claims.commands(["hang up call-1"]);
    claims.writes([
      "usage_reported",
      "participant_text_final",
      ...repeated("ending_operation_outcome", 2),
    ]);
    claims.deliveries(endOf, [endedBy[cause]]);

    return {
      whileOwed,
      sent: commitsAndHangUps(sim, before),
      delivered: delivered(sim),
      finalInput: sim.stored().record.finalInput,
      answer: sim.deliveries()[0]?.transcript.find((entry) => entry.role === "participant"),
    };
  });

  assert.deepEqual(
    outcomes,
    endCauses.map((cause) => ({
      whileOwed: { phase: "ending", sent: [] },
      sent: ["hang up call-1"],
      delivered: [{ ...endedBy[cause], warnings: [] }],
      finalInput: { outcome: "done", settlement: "settled", timedOut: false, commitId: "item-1" },
      answer: {
        role: "participant",
        commitId: "item-1",
        step: cause === "Stop" || cause === "a failure" ? "question-1" : "interviewing",
        text: "<last answer>",
        ignored: false,
      },
    })),
  );
});

test("D19 · D22 · X8 · Realtime · an answer committed and not yet transcribed when Ending starts, whose transcript never arrives: at package 7's drain checkpoint the call is hung up with the answer pending, and the result carries package 7's warnings, before Ending's cutoff and with no drain timeout; for Stop, the time limit, a failure and the closing's end", () => {
  const outcomes = endCauses.map((cause) => {
    const { sim, openai, claims, before } = intoEnding(cause);
    const endingStartedAt = sim.now();
    const cutoffAt = timerAt(sim.stored().lifecycle, "EndingCutoff");
    openai.settle();
    sim.advance(endingStartedAt + drainCheckpointPeriodMs - 1 - sim.now());
    const justBefore = commitsAndHangUps(sim, before);
    claims.commands([]);
    claims.writes(firstAnswersWrites(cause));
    sim.advance(1);
    const atCheckpoint = commitsAndHangUps(sim, before);
    // Settling the last answer gives up at the checkpoint; the hang-up goes out.
    claims.commands(["hang up call-1"]);
    claims.writes(["ending_operation_outcome"]);
    // OpenAI answers the hang-up: the session is closed.
    openai.settle();
    claims.commands([]);
    claims.writes(["ending_operation_outcome"]);
    claims.deliveries(endOf, [endedBy[cause]]);

    return {
      justBefore,
      atCheckpoint,
      endedBeforeCutoff: cutoffAt !== null && sim.now() < cutoffAt && delivered(sim).length === 1,
      delivered: delivered(sim),
      finalInput: sim.stored().record.finalInput,
    };
  });

  // Package 7 waits for the answer it holds until its nine-second drain checkpoint, then releases
  // the session with that answer still awaiting its transcript: it warns that the final input may
  // be incomplete and that the session closed with input pending.
  assert.deepEqual(
    outcomes,
    endCauses.map((cause) => ({
      justBefore: [],
      atCheckpoint: ["hang up call-1"],
      endedBeforeCutoff: true,
      delivered: [
        {
          ...endedBy[cause],
          warnings: ["final_input_may_be_incomplete", "session_closed_with_pending_input"],
        },
      ],
      // The settlement names the answer it waited for, whose commit holds it.
      finalInput: { outcome: "failed", settlement: null, timedOut: true, commitId: "item-1" },
    })),
  );
});

test("D22 · R12 · D21 · Realtime · a restart after the answer was committed and before its transcript: the handle keeps that the answer awaited its transcript, the call is hung up at once and the answer is lost with the session, its warnings in the order they arose", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  const itemId = openai.startSpeaking("<last answer>");
  openai.endTurn(itemId, null);
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes(untranscribedWrites);
  const kept = storedHandle(sim);
  openai.loseSide();
  sim.restart();
  openai.settle();

  assert.deepEqual(kept, {
    callId: "call-1",
    inputBuffered: false,
    awaitedCommit: itemId,
    sideConnectionOpen: true,
  });
  // As package 7's kit, which holds the answer: no commit, every side operation answered
  // unavailable, and the call hung up at once, since no transcript can reach the fresh
  // Performer. The release reports the gap as it starts; the hang-up's answer reports the
  // session closed with the answer still awaited; the answer's loss with it follows, and with it
  // the final input that may be incomplete, in the order they arose (D22). Package 7, measured
  // at 87e5b04c with its alarms firing when due, gives the gap, the incomplete final input and
  // session_close_unconfirmed: it never sees this session close (`host/completeness.test.ts`).
  claims.commands([
    "update ending:settle_last_answer#1.turns: -, input closed",
    "clear input ending:discard_later_input#1",
    "hang up call-1",
  ]);
  claims.writes(["restart", ...repeated("ending_operation_outcome", 2), "connection_lost"]);
  claims.deliveries(summary, [
    {
      outcome: "failed",
      endReason: "runtime_failed",
      warnings: [
        "provider_observation_gap",
        "session_closed_with_pending_input",
        "final_input_may_be_incomplete",
      ],
    },
  ]);
});

test("D22 · Realtime · the side connection's possible gap is reported as the release starts, as package 7's release reports it, so a hang-up that never answers before Ending's cutoff keeps it", () => {
  const sim = goodbye();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  // The side connection closes when nothing asked for it: the Run fails and Ending starts.
  feed(sim, recorded.sideLost());
  claims.commands(afterAnswerCommands);
  claims.writes(["usage_reported", "connection_lost"]);
  // OpenAI can no longer be reached; the hang-up never answers.
  feed(
    sim,
    recorded.sideUnavailable("ending:cancel_reply#1"),
    recorded.sideUnavailable("ending:settle_last_answer#1.turns"),
    recorded.sideUnavailable("ending:settle_last_answer#1"),
    recorded.sideUnavailable("ending:discard_later_input#1"),
  );
  claims.commands([]);
  claims.writes(repeated("ending_operation_outcome", 3));
  sim.advance((timerAt(sim.stored().lifecycle, "EndingCutoff") ?? sim.now()) - sim.now());

  claims.commands([]);
  claims.writes(["timer_fired:lifecycle:EndingCutoff"]);
  claims.deliveries(summary, [
    {
      outcome: "failed",
      endReason: "runtime_failed",
      warnings: [
        "provider_observation_gap",
        "final_input_may_be_incomplete",
        "drain_timed_out",
        "session_close_unconfirmed",
      ],
    },
  ]);
});
