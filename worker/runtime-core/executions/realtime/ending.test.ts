import { expect, test } from "vitest";
import { fakeDesign } from "../../designs/api/fakeDesign.testing.ts";
import { providerLedDesign } from "../../designs/providerLed/design.ts";
import { timerAt } from "../../lifecycle/lifecycle.ts";
import type { DeliveredResult } from "../../record/result.ts";
import { withFarewell, withoutFarewell } from "../../designs/api/inputSamples.testing.ts";
import { claim, repeated, summary, type Claims } from "../../run/claims.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  label,
  labelsSince,
  onRealtime,
  onSteps,
  openingWrites,
  recorded,
  releaseCommands,
  turnWrites,
  type OpenAiFake,
  type RealtimeSimulation,
} from "../../run/realtime.testing.ts";
import { fakeInput } from "../../run/scenario.testing.ts";
import { readHandle } from "./handle.ts";

/**
 * The instruction the closing reply is given before its sentence, as approved on 2026-11-05
 * (#1025): written out here, so that any change of the wording fails this test.
 */
const closingInstruction =
  "Speak only the following closing message, verbatim. Do not add, omit, or rephrase any words. Do not ask a question, request confirmation, or call a tool.";

/** Ending's drain checkpoint, 9 s after Ending started. */
const drainCheckpointPeriodMs = 9_000;

const withFarewellRun = () => onRealtime(providerLedDesign, withFarewell);
const stepped = () => onSteps();
const withoutFarewellRun = () => onRealtime(providerLedDesign, withoutFarewell);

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
const firstAnswerCommands = ["call create", "respond reply-1.3"];

const firstAnswerWrites = [...openingWrites, ...turnWrites];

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

test("R12 · Realtime · the stored handle keeps the call, whether speech is buffered, the answer committed while it still awaits its transcript and whether the side connection is open, as the Performer reports them", () => {
  const sim = stepped();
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
  expect(claims.commands()).toEqual(firstAnswerCommands);
  expect(claims.writes()).toEqual(firstAnswerWrites);
  feed(sim, recorded.sideLost());
  const lost = storedHandle(sim);
  expect(claims.commands()).toEqual(afterAnswerCommands);
  // The loss first reports that the usage still unreported is unknown.
  expect(claims.writes()).toEqual(["usage_reported", "connection_lost"]);

  const open = { callId: "call-1", inputBuffered: false, awaitedCommit: null };
  expect({ connected, speaking, committed, transcribed }).toStrictEqual({
    connected: { ...open, sideConnectionOpen: true },
    speaking: { ...open, inputBuffered: true, sideConnectionOpen: true },
    committed: { ...open, awaitedCommit: itemId, sideConnectionOpen: true },
    transcribed: { ...open, sideConnectionOpen: true },
  });
  // Losing the side connection while live fails the Run; the handle keeps that it closed.
  expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
  expect(lost).toStrictEqual({ ...open, sideConnectionOpen: false });
});

test("D22 · R12 · D21 · Realtime · after a restart, Ending decides from the handle's facts: buffered speech leaves the final input uncertain, an open side connection may have missed events", () => {
  const cases = (["speaking", "quiet"] as const).map((participant) => {
    const sim = stepped();
    const claims = claim(sim, label);
    const openai = fakeOpenAi(sim);
    firstAnswer(sim, openai);
    expect(claims.commands()).toEqual(firstAnswerCommands);
    expect(claims.writes()).toEqual(firstAnswerWrites);

    if (participant === "speaking") openai.startSpeaking("<half an answer>");
    expect(claims.writes()).toEqual(
      participant === "speaking" ? ["participant_started_speaking"] : [],
    );
    openai.loseSide();
    sim.restart();
    openai.settle();
    // After a restart every side operation is answered unavailable and the exact call is hung
    // up, once the last answer settled when speech was buffered; the release reports, as it
    // starts, the events the side connection may have missed. A restart while live leaves the
    // final input unsettled whether or not speech was buffered (#1148).
    expect(claims.commands()).toEqual(releaseCommands);
    expect(claims.writes()).toEqual(["restart", ...repeated("ending_operation_outcome", 3)]);
    expect(claims.deliveries(endOf)).toEqual([{ outcome: "failed", endReason: "runtime_failed" }]);

    return {
      delivered: delivered(sim),
      finalInput: sim.stored().record.finalInput,
    };
  });

  const uncertain = { outcome: "uncertain", timedOut: false, commitId: null };
  expect(cases).toStrictEqual([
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

test("D22 · R12 · D14 · Realtime · a restart in Ending: what the playback state needed is uncertain without a warning, the rest goes again and the handle answers it", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.speak(openai.latest(), ["<question 1, half>"]);
  expect(claims.commands()).toEqual(["call create", "respond reply-1.3"]);
  expect(claims.writes()).toEqual([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  expect(claims.commands()).toEqual([
    "cancel resp-1",
    "clear output ending:stop_output#1",
    ...releaseCommands,
  ]);
  expect(claims.writes()).toEqual(["stop"]);
  openai.loseSide();
  sim.restart();
  expect(claims.commands()).toEqual([
    "update ending:settle_last_answer#2.turns: -, input closed",
    "commit ending:settle_last_answer#2",
    "clear input ending:discard_later_input#2",
    "hang up call-1",
  ]);
  expect(claims.writes()).toEqual(["restart"]);
  openai.settle();

  expect(claims.writes()).toEqual(repeated("ending_operation_outcome", 3));
  expect(claims.deliveries(summary)).toEqual([
    {
      outcome: "ended",
      endReason: "participant_stopped",
      warnings: ["provider_observation_gap"],
    },
  ]);
});

test("D22 · Realtime · speech that starts after Ending's settlement closed input warns that the final input may be incomplete", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  expect(claims.commands()).toEqual(firstAnswerCommands);
  expect(claims.writes()).toEqual(firstAnswerWrites);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  expect(claims.commands()).toEqual(afterAnswerCommands);
  expect(claims.writes()).toEqual(["stop"]);
  // OpenAI has the settlement's commands but has not answered them: input is closed.
  feed(sim, recorded.speechStarted("item-late"));
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(["participant_started_speaking"]);
  openai.settle();

  // The cancelled reply's end reports its usage.
  expect(claims.writes()).toEqual(["usage_reported", ...repeated("ending_operation_outcome", 4)]);
  expect(claims.deliveries(summary)).toEqual([
    {
      outcome: "ended",
      endReason: "participant_stopped",
      warnings: ["final_input_may_be_incomplete"],
    },
  ]);
});

test("D22 · Realtime · a speech start that arrives again under an event id the side connection already carried, once Ending's settlement closed input, makes the final input ambiguous", () => {
  const warned = (["after", "before"] as const).map((firstHeard) => {
    const sim = stepped();
    const claims = claim(sim, label);
    const openai = fakeOpenAi(sim);
    firstAnswer(sim, openai);
    expect(claims.commands()).toEqual(firstAnswerCommands);
    expect(claims.writes()).toEqual(firstAnswerWrites);
    const late = recorded.speechStarted("item-late", "evt-late");

    if (firstHeard === "before") feed(sim, late);
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    // Speech heard before Stop leaves input buffered: the hang-up waits until the commit that
    // settles it is answered.
    const hangUpWaits = firstHeard === "before";
    expect(claims.commands()).toEqual(
      hangUpWaits ? afterAnswerCommands.slice(0, -1) : afterAnswerCommands,
    );
    expect(claims.writes()).toEqual([
      ...(hangUpWaits ? ["participant_started_speaking"] : []),
      "stop",
    ]);

    // OpenAI has the settlement's commands but has not answered them: input is closed.
    if (firstHeard === "after") feed(sim, late);
    feed(sim, late);
    // Each start heard once input closed is filed with its warning.
    expect(claims.commands()).toEqual([]);
    expect(claims.writes()).toEqual(
      repeated("participant_started_speaking", firstHeard === "after" ? 2 : 1),
    );
    openai.settle();
    // The cancelled reply's end reports its usage.
    expect(claims.commands()).toEqual(hangUpWaits ? ["hang up call-1"] : []);
    expect(claims.writes()).toEqual(["usage_reported", ...repeated("ending_operation_outcome", 4)]);
    expect(claims.deliveries(endOf)).toEqual([
      { outcome: "ended", endReason: "participant_stopped" },
    ]);

    return delivered(sim).map(({ warnings }) => warnings);
  });

  // The same start again is ambiguous whether it was first received before or after Ending
  // closed input.
  expect(warned).toStrictEqual([
    [["final_input_may_be_incomplete", "ambiguous_final_activity"]],
    [["ambiguous_final_activity"]],
  ]);
});

test("D22 · Realtime · a side connection lost during Ending fails nothing: what it owed is uncertain, and the release is still answered by the hang-up, with its warning when it failed", () => {
  const outcomes = (["ok", "failed"] as const).map((hangup) => {
    const sim = withFarewellRun();
    const claims = claim(sim, label);
    const openai = fakeOpenAi(sim);
    firstAnswer(sim, openai);
    expect(claims.commands()).toEqual(firstAnswerCommands);
    expect(claims.writes()).toEqual(firstAnswerWrites);
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    expect(claims.commands()).toEqual(afterAnswerCommands);
    expect(claims.writes()).toEqual(["stop"]);
    // The side connection ends before OpenAI answered any of Ending's operations. The hang-up
    // was already asked for, so its close is expected.
    feed(sim, recorded.sideLost());
    expect(claims.commands()).toEqual([]);
    expect(claims.writes()).toEqual(repeated("ending_operation_outcome", 3));
    expect(sim.stored().lifecycle.phase).toBe("ending");
    feed(sim, recorded.hungUp(hangup));
    expect(claims.commands()).toEqual([]);
    expect(claims.writes()).toEqual(["ending_operation_outcome"]);
    expect(claims.deliveries(endOf)).toEqual([
      { outcome: "ended", endReason: "participant_stopped" },
    ]);

    return {
      delivered: delivered(sim),
      finalInput: sim.stored().record.finalInput,
    };
  });

  const finalInput = {
    outcome: "uncertain",
    settlement: "nothing_to_settle",
    timedOut: false,
    commitId: null,
  };

  expect(outcomes).toStrictEqual([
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
  const sim = withFarewellRun();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  expect(claims.commands()).toEqual(firstAnswerCommands);
  expect(claims.writes()).toEqual(firstAnswerWrites);
  openai.loseSide();
  feed(sim, recorded.sideLost());
  expect(claims.commands()).toEqual(afterAnswerCommands);
  expect(claims.writes()).toEqual(["usage_reported", "connection_lost"]);
  expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
  openai.settle();

  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(repeated("ending_operation_outcome", 4));
  // No session carried the settlement of the last answer: the final input may be incomplete, as
  // the drain gives it up, after the release reported the gap (`host/completeness.test.ts`).
  expect(claims.deliveries(summary)).toEqual([
    {
      outcome: "failed",
      endReason: "runtime_failed",
      warnings: ["provider_observation_gap", "final_input_may_be_incomplete"],
    },
  ]);
});

test("D9 · X3 · Realtime · every session the Performer sends keeps interrupt_response off, through moves and the closing", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  expect(claims.commands()).toEqual(firstAnswerCommands);
  expect(claims.writes()).toEqual(firstAnswerWrites);
  openai.call(openai.latest(), "next_question");
  openai.finish(openai.latest());
  openai.settle();
  expect(claims.commands()).toEqual([
    "answer call-1",
    "update reply-2.1: <step 2>, automatic",
    "respond reply-2.3",
  ]);
  expect(claims.writes()).toEqual([
    "tool_call",
    "usage_reported",
    "output_ended",
    "usage_reported",
  ]);
  openai.reply(openai.latest(), ["<question 2>"]);
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(["output_words_produced", "usage_reported", "output_ended"]);
  sim.advance(sim.run().stored.lifecycle.limits.timeLimitMs);
  expect(claims.commands()).toEqual(["update closing.0: -, input closed"]);
  expect(claims.writes()).toEqual([
    ...repeated("browser_presence_report", 11),
    "timer_fired:lifecycle:TimeLimit",
    "browser_presence_report",
  ]);
  openai.settle();
  expect(claims.commands()).toEqual([`respond closing.5: ${closingInstruction}\n\n<farewell>`]);
  expect(claims.writes()).toEqual(["usage_reported"]);

  const interrupts = sim.commands().flatMap((command) => {
    if (command.driver === "call")
      return command.op === "create" ? [command.session.turnDetection?.interrupt_response] : [];

    return command.event.type === "session.update"
      ? [command.event.session.audio.input.turn_detection?.interrupt_response ?? "input closed"]
      : [];
  });

  expect(interrupts).toStrictEqual([false, false, "input closed"]);
});

test("S5 · Realtime · the Record keeps the final-input evidence: how settling the last answer came out and the commit that settled it", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  expect(claims.commands()).toEqual(firstAnswerCommands);
  expect(claims.writes()).toEqual(firstAnswerWrites);
  openai.startSpeaking("<last words>");
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  // The hang-up waits until the words the commit settles are transcribed.
  expect(claims.commands()).toEqual([
    "cancel resp-2",
    "update ending:settle_last_answer#1.turns: -, input closed",
    "commit ending:settle_last_answer#1",
    "clear input ending:discard_later_input#1",
  ]);
  expect(claims.writes()).toEqual(["participant_started_speaking", "stop"]);
  openai.settle();
  // The cancel settles; the commit reports the last words' usage and turn, their transcript
  // their usage and text; then the rest of Ending settles.
  expect(claims.commands()).toEqual(["hang up call-1"]);
  expect(claims.writes()).toEqual([
    "usage_reported",
    "ending_operation_outcome",
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
    "participant_text_final",
    ...repeated("ending_operation_outcome", 3),
  ]);
  expect(claims.deliveries(summary)).toEqual([
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);

  expect(sim.stored().record.finalInput).toStrictEqual({
    outcome: "done",
    settlement: "settled",
    timedOut: false,
    commitId: "item-2",
  });
  // The last words started while the reply played, in a Run that does not allow interruption:
  // they settle the last answer and are kept, marked ignored (D9).
  expect(sim.deliveries()[0]?.transcript.at(-1)).toStrictEqual({
    role: "participant",
    commitId: "item-2",
    step: "step-1",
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
  /**
   * What the Run sent until the answer was committed, until Ending's cause came, and at the pass
   * that started Ending, and the phase that pass left: `intoEndingSent` says what it should be.
   */
  arranged: Readonly<{
    answered: Readonly<{ commands: readonly string[]; writes: readonly string[] }>;
    caused: Readonly<{ commands: readonly string[]; writes: readonly string[] }>;
    phase: string;
    started: Readonly<{ commands: readonly string[]; writes: readonly string[] }>;
  }>;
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
 * fake asking for a reply, ends with it (D6); `finish` without a farewell closes with no
 * farewell, so the closing ends once the reply played and the margin passed. What the Run sent
 * until Ending started is claimed and returned as `arranged`.
 */
function runFor(cause: EndCause): RealtimeSimulation {
  if (cause === "the time limit")
    return onRealtime(fakeDesign({ onTimeLimit: "speak" }), fakeInput());

  return cause === "the closing's end" ? withoutFarewellRun() : stepped();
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
  const answered = sent(claims);
  const reply = openai.latest();
  const closing = cause === "the closing's end";

  // The closing's end comes once the reply finishing the Run played; no other cause waits for it.
  if (closing) {
    openai.speak(reply, ["<last words>"]);
    openai.call(reply, "finish");
    openai.settle();
    openai.finish(reply);
    openai.play(reply);
  }

  const caused = sent(claims);
  const before = sim.commands().length;

  switch (cause) {
    case "Stop":
      sim.send({
        source: "browser",
        kind: "stop",
        cause: "participant_stopped",
      });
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

  const arranged = {
    answered,
    caused,
    phase: sim.stored().lifecycle.phase,
    started: sent(claims),
  };

  return { sim, openai, claims, itemId, before, arranged };
}

/** Claims what the Run sent since the last claims, commands and writes, and returns it. */
function sent(claims: Claims) {
  return { commands: claims.commands(), writes: claims.writes() };
}

/**
 * What `intoEnding` arranged for the cause: the call and the opening asked for; for the closing's
 * end, the finish answered and the closing's reply played; then Ending started. Settling the last
 * answer commits nothing: the answer committed awaits its transcript. The reply OpenAI started is
 * cancelled, unless it already played.
 */
function intoEndingSent(cause: EndCause): IntoEnding["arranged"] {
  const closing = cause === "the closing's end";

  return {
    answered: { commands: ["call create", "respond reply-1.3"], writes: untranscribedWrites },
    caused: {
      commands: closing ? ["answer call-1", "update closing.0: -, input closed"] : [],
      writes: closing
        ? ["output_words_produced", "tool_call", "usage_reported", "output_ended", "output_played"]
        : [],
    },
    phase: "ending",
    started: {
      commands: [
        ...(closing ? [] : ["cancel resp-2"]),
        "update ending:settle_last_answer#1.turns: -, input closed",
        "clear input ending:discard_later_input#1",
      ],
      writes: endingStartWrites[cause],
    },
  };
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

test("D19 · D22 · Realtime · an answer committed and not yet transcribed when Ending starts: nothing is committed, the call stays up, and its transcript puts the answer in the transcript; for Stop, the time limit, a failure and the closing's end", () => {
  const outcomes = endCauses.map((cause) => {
    const { sim, openai, claims, itemId, before, arranged } = intoEnding(cause);
    expect(arranged).toStrictEqual(intoEndingSent(cause));
    openai.settle();
    // OpenAI answered every command Ending sent; only the answer's transcript is owed.
    const whileOwed = {
      phase: sim.stored().lifecycle.phase,
      sent: commitsAndHangUps(sim, before),
    };
    expect(claims.commands()).toEqual([]);
    expect(claims.writes()).toEqual(firstAnswersWrites(cause));
    openai.transcribe(itemId, "<last answer>");
    openai.settle();
    expect(claims.commands()).toEqual(["hang up call-1"]);
    expect(claims.writes()).toEqual([
      "usage_reported",
      "participant_text_final",
      ...repeated("ending_operation_outcome", 2),
    ]);
    expect(claims.deliveries(endOf)).toEqual([endedBy[cause]]);

    return {
      whileOwed,
      sent: commitsAndHangUps(sim, before),
      delivered: delivered(sim),
      finalInput: sim.stored().record.finalInput,
      answer: sim.deliveries()[0]?.transcript.find((entry) => entry.role === "participant"),
    };
  });

  expect(outcomes).toStrictEqual(
    endCauses.map((cause) => ({
      whileOwed: { phase: "ending", sent: [] },
      sent: ["hang up call-1"],
      delivered: [{ ...endedBy[cause], warnings: [] }],
      finalInput: {
        outcome: "done",
        settlement: "settled",
        timedOut: false,
        commitId: "item-1",
      },
      answer: {
        role: "participant",
        commitId: "item-1",
        step: cause === "the closing's end" ? "conversation" : "step-1",
        text: "<last answer>",
        ignored: false,
      },
    })),
  );
});

test("D19 · D22 · X8 · Realtime · an answer committed and not yet transcribed when Ending starts, whose transcript never arrives: at the drain checkpoint the call is hung up with the answer pending, and the result warns of it, before Ending's cutoff and with no drain timeout; for Stop, the time limit, a failure and the closing's end", () => {
  const outcomes = endCauses.map((cause) => {
    const { sim, openai, claims, before, arranged } = intoEnding(cause);
    expect(arranged).toStrictEqual(intoEndingSent(cause));
    const endingStartedAt = sim.now();
    const cutoffAt = timerAt(sim.stored().lifecycle, "EndingCutoff");
    openai.settle();
    sim.advance(endingStartedAt + drainCheckpointPeriodMs - 1 - sim.now());
    const justBefore = commitsAndHangUps(sim, before);
    expect(claims.commands()).toEqual([]);
    expect(claims.writes()).toEqual(firstAnswersWrites(cause));
    sim.advance(1);
    const atCheckpoint = commitsAndHangUps(sim, before);
    // Settling the last answer gives up at the checkpoint; the hang-up goes out.
    expect(claims.commands()).toEqual(["hang up call-1"]);
    expect(claims.writes()).toEqual(["ending_operation_outcome"]);
    // OpenAI answers the hang-up: the session is closed.
    openai.settle();
    expect(claims.commands()).toEqual([]);
    expect(claims.writes()).toEqual(["ending_operation_outcome"]);
    expect(claims.deliveries(endOf)).toEqual([endedBy[cause]]);

    return {
      justBefore,
      atCheckpoint,
      endedBeforeCutoff: cutoffAt !== null && sim.now() < cutoffAt && delivered(sim).length === 1,
      delivered: delivered(sim),
      finalInput: sim.stored().record.finalInput,
    };
  });

  // Ending waits for the answer until its nine-second drain checkpoint, then releases the
  // session with that answer still awaiting its transcript: it warns that the final input may be
  // incomplete and that the session closed with input pending.
  expect(outcomes).toStrictEqual(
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
      finalInput: {
        outcome: "failed",
        settlement: null,
        timedOut: true,
        commitId: "item-1",
      },
    })),
  );
});

test("D22 · R12 · D21 · Realtime · a restart after the answer was committed and before its transcript: the handle keeps that the answer awaited its transcript, the call is hung up at once and the answer's settlement, which cannot be sent, is uncertain for that commit, its warnings in the order they arose", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  const itemId = openai.startSpeaking("<last answer>");
  openai.endTurn(itemId, null);
  expect(claims.commands()).toEqual(["call create", "respond reply-1.3"]);
  expect(claims.writes()).toEqual(untranscribedWrites);
  const kept = storedHandle(sim);
  openai.loseSide();
  sim.restart();
  openai.settle();

  expect(kept).toStrictEqual({
    callId: "call-1",
    inputBuffered: false,
    awaitedCommit: itemId,
    sideConnectionOpen: true,
  });
  // No commit, every side operation answered unavailable, and the call hung up at once, since
  // no transcript can reach the fresh Performer. The release reports the gap as it starts; the
  // session update settling the answer sends cannot be sent, which settles it as uncertain,
  // naming the commit it waited for, so the final input may be incomplete; the hang-up's answer
  // then reports the session closed with the answer still awaited, in the order they arose (D22).
  expect(claims.commands()).toEqual([
    "update ending:settle_last_answer#1.turns: -, input closed",
    "clear input ending:discard_later_input#1",
    "hang up call-1",
  ]);
  expect(claims.writes()).toEqual(["restart", ...repeated("ending_operation_outcome", 3)]);
  expect(sim.stored().record.finalInput).toEqual({
    outcome: "uncertain",
    settlement: null,
    timedOut: false,
    commitId: itemId,
  });
  expect(claims.deliveries(summary)).toEqual([
    {
      outcome: "failed",
      endReason: "runtime_failed",
      warnings: [
        "provider_observation_gap",
        "final_input_may_be_incomplete",
        "session_closed_with_pending_input",
      ],
    },
  ]);
});

test("D22 · Realtime · the side connection's possible gap is reported as the release starts, so a hang-up that never answers before Ending's cutoff keeps it", () => {
  const sim = withFarewellRun();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  expect(claims.commands()).toEqual(firstAnswerCommands);
  expect(claims.writes()).toEqual(firstAnswerWrites);
  // The side connection closes when nothing asked for it: the Run fails and Ending starts.
  feed(sim, recorded.sideLost());
  expect(claims.commands()).toEqual(afterAnswerCommands);
  expect(claims.writes()).toEqual(["usage_reported", "connection_lost"]);
  // OpenAI can no longer be reached; the hang-up never answers.
  feed(
    sim,
    recorded.sideUnavailable("ending:cancel_reply#1"),
    recorded.sideUnavailable("ending:settle_last_answer#1.turns"),
    recorded.sideUnavailable("ending:settle_last_answer#1"),
    recorded.sideUnavailable("ending:discard_later_input#1"),
  );
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(repeated("ending_operation_outcome", 3));
  sim.advance((timerAt(sim.stored().lifecycle, "EndingCutoff") ?? sim.now()) - sim.now());

  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(["timer_fired:lifecycle:EndingCutoff"]);
  expect(claims.deliveries(summary)).toEqual([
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

test("D19 · D22 · R12 · Realtime · an answer committed and not yet transcribed, with no speech buffered, once the side connection is gone: the session update settling it would send cannot be sent, so its settlement is uncertain at once for that commit, and a hang-up that fails, stays unknown or times out ends the Run then, before Ending's cutoff and with no drain timeout; after a restart, and after the side connection's loss while live", () => {
  const hangUps = ["failed", "uncertain", "timed_out"] as const;

  const outcomes = (["restart", "side lost"] as const).flatMap((cause) =>
    hangUps.map((hangUp) => {
      const sim = stepped();
      const claims = claim(sim, label);
      const openai = fakeOpenAi(sim);
      goLive(sim);
      openai.settle();
      openai.reply(openai.latest(), ["<question 1>"]);
      const itemId = openai.startSpeaking("<last answer>");
      openai.endTurn(itemId, null);
      expect(claims.commands()).toEqual(["call create", "respond reply-1.3"]);
      expect(claims.writes()).toEqual(untranscribedWrites);
      // From now on every side command comes back unavailable, and the hang-up does not hang up.
      openai.loseSide();
      openai.answerHangUps(hangUp);

      if (cause === "restart") sim.restart();
      else feed(sim, recorded.sideLost());
      const endingAt = sim.now();
      const cutoffAt = timerAt(sim.stored().lifecycle, "EndingCutoff");
      openai.settle();

      return {
        commands: claims.commands(),
        writes: claims.writes(),
        endedAfterMs: sim.now() - endingAt,
        cutoffStillAhead: cutoffAt !== null && sim.now() < cutoffAt,
        finalInput: sim.stored().record.finalInput,
        delivered: claims.deliveries(summary),
      };
    }),
  );

  // Settling the answer sends only the session update that stops automatic turns, as no speech
  // is buffered to commit; the release hangs up at once, as no transcript can arrive.
  const commands = [
    "update ending:settle_last_answer#1.turns: -, input closed",
    "clear input ending:discard_later_input#1",
    "hang up call-1",
  ];

  const release = {
    failed: ["session_release_failed"],
    uncertain: ["session_release_uncertain"],
    timed_out: ["session_release_uncertain", "session_release_timed_out"],
  };

  expect(outcomes).toEqual(
    (["restart", "side lost"] as const).flatMap((cause) =>
      hangUps.map((hangUp) => ({
        // Lost while live, the side connection fails the Run, which first reports the usage it
        // would have carried as unknown, and Ending also cancels the reply OpenAI started.
        commands: cause === "restart" ? commands : ["cancel resp-2", ...commands],
        writes:
          cause === "restart"
            ? ["restart", ...repeated("ending_operation_outcome", 3)]
            : ["usage_reported", "connection_lost", ...repeated("ending_operation_outcome", 4)],
        // No time passes: every operation has its answer at once.
        endedAfterMs: 0,
        cutoffStillAhead: true,
        // The settlement names the commit it waited for, whose words can no longer arrive.
        finalInput: {
          outcome: "uncertain",
          settlement: null,
          timedOut: false,
          commitId: "item-1",
        },
        delivered: [
          {
            outcome: "failed",
            endReason: "runtime_failed",
            warnings: [
              "provider_observation_gap",
              "final_input_may_be_incomplete",
              ...release[hangUp],
            ],
          },
        ],
      })),
    ),
  );
});

test("D19 · D22 · Realtime · an answer committed and not yet transcribed when Ending starts, with no speech buffered, when OpenAI refuses the session update settling it sends: its settlement is uncertain at once for that commit, and the call is hung up then, before Ending's drain checkpoint and cutoff and with no drain timeout; for Stop, the time limit, a failure and the closing's end", () => {
  const outcomes = endCauses.map((cause) => {
    const { sim, openai, claims, before, arranged } = intoEnding(cause);
    expect(arranged).toStrictEqual(intoEndingSent(cause));
    const endingAt = sim.now();
    const cutoffAt = timerAt(sim.stored().lifecycle, "EndingCutoff");
    // Settling the answer sends only the session update that stops automatic turns, as no speech
    // is buffered to commit; OpenAI answers that update with an error.
    openai.refuseUpdate("ending:settle_last_answer#1.turns", "invalid_value");
    openai.settle();
    expect(claims.commands()).toEqual(["hang up call-1"]);
    expect(claims.writes()).toEqual([
      ...firstAnswersWrites(cause),
      ...repeated("ending_operation_outcome", 2),
    ]);
    expect(claims.deliveries(endOf)).toEqual([endedBy[cause]]);

    return {
      sent: commitsAndHangUps(sim, before),
      endedAfterMs: sim.now() - endingAt,
      endedBeforeCutoff: cutoffAt !== null && sim.now() < cutoffAt && delivered(sim).length === 1,
      delivered: delivered(sim),
      finalInput: sim.stored().record.finalInput,
    };
  });

  // The refused update leaves unknown whether the answer settled: the settlement is uncertain,
  // naming the commit it waited for, so the final input may be incomplete; the hang-up goes out
  // at once, and its answer reports the session closed with that answer still awaited.
  expect(outcomes).toEqual(
    endCauses.map((cause) => ({
      sent: ["hang up call-1"],
      endedAfterMs: 0,
      endedBeforeCutoff: true,
      delivered: [
        {
          ...endedBy[cause],
          warnings: ["final_input_may_be_incomplete", "session_closed_with_pending_input"],
        },
      ],
      finalInput: {
        outcome: "uncertain",
        settlement: null,
        timedOut: false,
        commitId: "item-1",
      },
    })),
  );
});

test("D22 · Realtime · with speech buffered when Ending starts, OpenAI refusing the session update that stops automatic turns leaves the settlement uncertain, though the commit still goes out and its words are kept", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  expect(claims.commands()).toEqual(firstAnswerCommands);
  expect(claims.writes()).toEqual(firstAnswerWrites);
  openai.startSpeaking("<last words>");
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  expect(claims.commands()).toEqual([
    "cancel resp-2",
    "update ending:settle_last_answer#1.turns: -, input closed",
    "commit ending:settle_last_answer#1",
    "clear input ending:discard_later_input#1",
  ]);
  expect(claims.writes()).toEqual(["participant_started_speaking", "stop"]);
  openai.refuseUpdate("ending:settle_last_answer#1.turns", "invalid_value");
  openai.settle();
  // The refusal answers the settlement before its commit does: automatic turns may have gone on,
  // so whether the commit holds the participant's last words is unknown, and no commit is named.
  // The commit's words still reach the transcript.
  expect(claims.commands()).toEqual(["hang up call-1"]);
  expect(claims.writes()).toEqual([
    "usage_reported",
    ...repeated("ending_operation_outcome", 2),
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
    "participant_text_final",
    ...repeated("ending_operation_outcome", 2),
  ]);
  expect(claims.deliveries(summary)).toEqual([
    {
      outcome: "ended",
      endReason: "participant_stopped",
      warnings: ["final_input_may_be_incomplete"],
    },
  ]);
  expect(sim.stored().record.finalInput).toEqual({
    outcome: "uncertain",
    settlement: null,
    timedOut: false,
    commitId: null,
  });
  expect(sim.deliveries()[0]?.transcript.at(-1)).toEqual({
    role: "participant",
    commitId: "item-2",
    step: "step-1",
    text: "<last words>",
    ignored: true,
  });
});

test("Realtime · the closing's farewell asked for, then the side connection lost before its request went out: once the side connection reports the request unavailable, Ending's cancel of the farewell is done, as OpenAI can never create it, and Ending ends then, before its cutoff and with no drain timeout, whether the hang-up succeeds, fails, stays unknown or times out (#95)", () => {
  const hangUps = ["ok", "failed", "uncertain", "timed_out"] as const;

  const outcomes = hangUps.map((hangUp) => {
    const sim = withFarewellRun();
    const claims = claim(sim, label);
    const openai = fakeOpenAi(sim);
    firstAnswer(sim, openai);
    expect(claims.commands()).toEqual(firstAnswerCommands);
    expect(claims.writes()).toEqual(firstAnswerWrites);
    // OpenAI's reply to the answer calls `finish`: the closing asks for its farewell once that
    // reply has played, and OpenAI has not yet created it.
    const reply = openai.latest();
    openai.speak(reply, ["<last words>"]);
    openai.call(reply, "finish");
    openai.settle();
    openai.finish(reply);
    openai.play(reply);
    expect(claims.commands()).toEqual([
      "answer call-1",
      "update closing.0: -, input closed",
      `respond closing.5: ${closingInstruction}\n\nThank you. Goodbye.`,
    ]);
    expect(claims.writes()).toEqual([
      "output_words_produced",
      "tool_call",
      "usage_reported",
      "output_ended",
    ]);
    // The side connection closes before its driver sent the request: the call's loss reaches the
    // Run first and ends it, and the request is reported unavailable after it.
    openai.loseSide();
    openai.answerHangUps(hangUp);
    feed(sim, recorded.sideLost());
    expect(sim.stored().lifecycle.phase).toBe("ending");
    // The farewell, only asked for, sends no cancel: it waits for OpenAI to create it.
    expect(claims.commands()).toEqual([
      "update ending:settle_last_answer#1.turns: -, input closed",
      "commit ending:settle_last_answer#1",
      "clear input ending:discard_later_input#1",
      "hang up call-1",
    ]);
    expect(claims.writes()).toEqual(["usage_reported", "connection_lost"]);
    const endingAt = sim.now();
    const cutoffAt = timerAt(sim.stored().lifecycle, "EndingCutoff");
    openai.settle();
    expect(claims.commands()).toEqual([]);
    // The farewell's request reported unsent settles the cancel; Ending's side commands, unsent
    // too, settle the last answer and the discard, and the hang-up's answer the release.
    expect(claims.writes()).toEqual(repeated("ending_operation_outcome", 4));

    return {
      endedAfterMs: sim.now() - endingAt,
      cutoffStillAhead: cutoffAt !== null && sim.now() < cutoffAt,
      cancel: sim.stored().lifecycle.attempts.find(({ operation }) => operation === "cancel_reply"),
      delivered: claims.deliveries(summary),
    };
  });

  const release = {
    ok: [],
    failed: ["session_release_failed"],
    uncertain: ["session_release_uncertain"],
    timed_out: ["session_release_uncertain", "session_release_timed_out"],
  };

  // The cancel has one outcome: a hang-up that succeeds, which also answers the cancel of a reply
  // OpenAI never created, finds it already done.
  expect(outcomes).toEqual(
    hangUps.map((hangUp) => ({
      // No time passes: the request's unavailability answers the cancel at once.
      endedAfterMs: 0,
      cutoffStillAhead: true,
      cancel: {
        operation: "cancel_reply",
        outputId: "run:closing",
        status: "done",
        attempts: 1,
      },
      // The call lost once closing ends the closing as the agent asked, its farewell failed; the
      // cancel leaves no warning of its own, and Ending no drain timeout.
      delivered: [
        {
          outcome: "ended",
          endReason: "agent_requested_end",
          warnings: ["closing_response_failed", "provider_observation_gap", ...release[hangUp]],
        },
      ],
    })),
  );
});
