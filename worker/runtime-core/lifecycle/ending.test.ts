import { expect, test } from "vitest";
import type { RuntimeWarning } from "../../shared/contracts/resultWarnings.ts";
import { fakeInput, goLive, scenario, settleEnding } from "../run/scenario.testing.ts";
import type { FakeSimulation } from "../run/scenario.testing.ts";
import { timerAt, type DeliveryOutcome } from "./lifecycle.ts";

function result(sim: FakeSimulation) {
  return sim.deliveries().map(({ outcome, endReason, warnings }) => ({
    outcome,
    endReason,
    warnings,
  }));
}

function answer(sim: FakeSimulation, directiveId: string, outcome: "done" | "failed" = "done") {
  sim.raw({ type: "operation_done", directiveId, outcome });
}

test("D19 · at Ending's cutoff, what is still outstanding fails with its timeout warnings and the Run ends", () => {
  const sim = scenario();
  goLive(sim);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  answer(sim, "ending:cancel_reply#1");
  answer(sim, "ending:settle_last_answer#1");
  sim.advance(9_999);
  expect(sim.stored().lifecycle.phase).toBe("ending");
  sim.advance(1);

  expect(sim.stored().lifecycle.phase).toBe("ended");
  expect(result(sim)).toStrictEqual([
    {
      outcome: "ended",
      endReason: "participant_stopped",
      warnings: ["drain_timed_out", "post_end_input_leaked", "session_close_unconfirmed"],
    },
  ]);
});

test("D12 · a Stop ends a live Run with the end reason its request names: participant_disconnected for a page that left, runtime_failed for a failed application start", () => {
  const reasons = (["participant_disconnected", "runtime_failed"] as const).map((cause) => {
    const sim = scenario();
    goLive(sim);
    sim.send({ source: "browser", kind: "stop", cause });
    settleEnding(sim);

    return result(sim).map(({ outcome, endReason }) => ({
      outcome,
      endReason,
    }));
  });

  expect(reasons).toStrictEqual([
    [{ outcome: "ended", endReason: "participant_disconnected" }],
    [{ outcome: "failed", endReason: "runtime_failed" }],
  ]);
});

test("D12 · D22 · a Stop for a failed application start during Ending keeps the reason and adds runtime_failed_during_finalization", () => {
  const sim = scenario();
  goLive(sim);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  sim.send({ source: "browser", kind: "stop", cause: "runtime_failed" });
  settleEnding(sim);

  expect(result(sim)).toStrictEqual([
    {
      outcome: "ended",
      endReason: "participant_stopped",
      warnings: ["runtime_failed_during_finalization"],
    },
  ]);
});

test("D20 · a Run whose browser audio is not ready fifteen seconds after the execution connected fails", () => {
  const sim = scenario();
  sim.advance(5_000);
  sim.raw({ type: "connected", handle: "session-1" });
  sim.advance(14_999);
  expect(sim.stored().lifecycle.phase).toBe("starting");
  sim.advance(1);
  settleEnding(sim);

  expect(result(sim)).toStrictEqual([
    { outcome: "failed", endReason: "runtime_failed", warnings: [] },
  ]);
});

test("D20 · an execution that never connects within the start budget fails the Run", () => {
  const sim = scenario();
  sim.send({ source: "browser", kind: "browser_audio_ready" });
  sim.advance(29_999);
  expect(sim.stored().lifecycle.phase).toBe("starting");
  sim.advance(1);
  settleEnding(sim);

  expect(result(sim)).toStrictEqual([
    { outcome: "failed", endReason: "runtime_failed", warnings: [] },
  ]);
});

function report(sim: FakeSimulation, mediaPresent: boolean): void {
  sim.send({
    source: "browser",
    kind: "browser_presence_report",
    mediaPresent,
  });
}

test("D20 · the presence deadline is set fifteen seconds after the Run goes live, and each presence report moves it to fifteen seconds after that report", () => {
  const sim = scenario();
  sim.presence(null);
  sim.raw({ type: "connected", handle: "session-1" });
  sim.advance(2_000);
  // Before the Run is live, a report changes nothing.
  report(sim, true);
  const starting = timerAt(sim.stored().lifecycle, "PresenceGrace");
  sim.send({ source: "browser", kind: "browser_audio_ready" });
  const live = timerAt(sim.stored().lifecycle, "PresenceGrace");
  sim.advance(4_000);
  report(sim, true);
  const renewed = timerAt(sim.stored().lifecycle, "PresenceGrace");
  // A first report of absent media renews it too.
  sim.advance(4_000);
  report(sim, false);
  const absent = timerAt(sim.stored().lifecycle, "PresenceGrace");

  expect([starting, live, renewed, absent]).toStrictEqual([null, 17_000, 21_000, 25_000]);
});

test("D20 · a browser that stops reporting, or whose media stays absent, ends the live Run with participant_disconnected fifteen seconds after the last renewal", () => {
  const silent = scenario();
  goLive(silent);
  silent.advance(12_000);
  silent.presence(null);
  // The last report came at 10 s.
  silent.advance(12_999);
  expect(silent.stored().lifecycle.phase).toBe("live");
  silent.advance(1);
  settleEnding(silent);

  const absent = scenario();
  goLive(absent);
  absent.presence({ mediaPresent: false });
  // Absent at 5 s, then still absent: the deadline stays 15 s after the first absence.
  absent.advance(19_999);
  expect(absent.stored().lifecycle.phase).toBe("live");
  absent.advance(1);
  settleEnding(absent);

  // Media back before the deadline renews it.
  const back = scenario();
  goLive(back);
  back.presence({ mediaPresent: false });
  back.advance(14_000);
  back.presence({ mediaPresent: true });
  back.advance(30_000);

  expect([silent, absent].map((sim) => ({ at: sim.now(), delivered: result(sim) }))).toStrictEqual([
    {
      at: 25_000,
      delivered: [
        {
          outcome: "ended",
          endReason: "participant_disconnected",
          warnings: [],
        },
      ],
    },
    {
      at: 20_000,
      delivered: [
        {
          outcome: "ended",
          endReason: "participant_disconnected",
          warnings: [],
        },
      ],
    },
  ]);
  expect(back.stored().lifecycle.phase).toBe("live");
});

test("D20 · R8 · in closing, reports still renew the presence deadline, and running out ends the closing like Stop: the reason is kept, with closing_interrupted if the final output had not played", () => {
  const outcomes = (["not played", "played"] as const).map((farewell) => {
    const sim = scenario({}, { ...fakeInput(), closingAllowanceMs: 60_000 });
    goLive(sim);
    closeByTool(sim);
    // Reports keep the deadline away while the browser reports; the last one comes at 30 s.
    sim.advance(30_000);
    sim.presence(null);
    sim.advance(14_000);
    expect(sim.stored().lifecycle.phase).toBe("closing");

    // Played at 44 s, its margin would end the closing at 46 s; the deadline comes at 45 s.
    if (farewell === "played") sim.raw({ type: "output_played", outputId: "run:closing" });
    sim.advance(1_000);
    expect(sim.stored().lifecycle.phase).toBe("ending");
    settleEnding(sim);

    return result(sim);
  });

  expect(outcomes).toStrictEqual([
    [
      {
        outcome: "ended",
        endReason: "agent_requested_end",
        warnings: ["closing_interrupted"],
      },
    ],
    [{ outcome: "ended", endReason: "agent_requested_end", warnings: [] }],
  ]);
});

test("D20 · D6 · a presence deadline due at exactly the time limit: the time limit wins", () => {
  const outcomes = (["speak", "close"] as const).map((onTimeLimit) => {
    const sim = scenario({ onTimeLimit }, { ...fakeInput(), timeLimitMs: 15_000 });
    goLive(sim);
    sim.presence(null);
    sim.advance(15_000);
    settleEnding(sim);

    return result(sim);
  });

  // The time limit ends the Run, or closes it; the presence deadline then ends that closing
  // like Stop, with the time limit's reason kept (D20).
  expect(outcomes).toStrictEqual([
    [{ outcome: "ended", endReason: "timebox_reached", warnings: [] }],
    [
      {
        outcome: "ended",
        endReason: "timebox_reached",
        warnings: ["closing_interrupted"],
      },
    ],
  ]);
});

test("R12 · an execution that connects after Stop is released, and its handle never becomes the Run's", () => {
  const sim = scenario();
  sim.send({ source: "browser", kind: "browser_audio_ready" });
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  // The execution was asked to connect: Ending holds a release for it until its outcome.
  expect(sim.commands().slice(1)).toStrictEqual([
    {
      op: "ending_operation",
      directiveId: "ending:release_session#1",
      operation: "release_session",
      attempt: 1,
      handle: null,
    },
  ]);
  expect(sim.stored().lifecycle.phase).toBe("ending");
  answer(sim, "ending:release_session#1");
  expect(sim.stored().lifecycle.phase).toBe("ended");

  // After the end, a connection that arrives anyway is released on its own.
  const before = sim.commands().length;
  sim.raw({ type: "connected", handle: "late-session" });
  expect(sim.commands().slice(before)).toStrictEqual([
    {
      op: "ending_operation",
      directiveId: "late:release_session#1",
      operation: "release_session",
      attempt: 1,
      handle: "late-session",
    },
  ]);
  expect(sim.stored().lifecycle.executionHandle).toBe(null);
});

function failDelivery(sim: FakeSimulation): void {
  answerDelivery(sim, "temporary_failure");
}

/** The delivery driver answers the attempt last sent. */
function answerDelivery(sim: FakeSimulation, outcome: DeliveryOutcome): void {
  sim.send({
    source: "runtime",
    kind: "delivery_outcome",
    attempt: sim.deliveries().length,
    outcome,
  });
}

test("D27 · after a temporary failure a DeliveryRetry timer delivers again, 2 s then doubling to at most 8 s; retries stop 30 s after the result froze", () => {
  const sim = scenario();
  goLive(sim);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  settleEnding(sim);
  const retries: number[] = [];

  for (let attempt = 0; attempt < 10; attempt += 1) {
    failDelivery(sim);
    const at = timerAt(sim.stored().lifecycle, "DeliveryRetry");

    if (at === null) break;
    retries.push(at);
    sim.advance(at - sim.now());
  }

  expect(retries).toStrictEqual([2_000, 6_000, 14_000, 22_000]);
  expect(sim.deliveries().length).toBe(5);
  expect(sim.stored().lifecycle.delivery).toStrictEqual({
    status: "expired",
    attempts: 5,
    frozenAt: 0,
  });
});

test("D27 · each attempt is recorded before it goes out, with a retry set for when the next would be due had it failed at its bound; an outcome answers only the attempt it names", () => {
  const sim = scenario();
  goLive(sim);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  settleEnding(sim);
  const frozenAt = sim.now();

  const retry = () => ({
    delivery: sim.stored().lifecycle.delivery,
    retryAt: timerAt(sim.stored().lifecycle, "DeliveryRetry"),
  });

  // Recorded with the frozen result: the attempt, and its retry at the 4 s bound plus 2 s.
  expect(retry()).toStrictEqual({
    delivery: { status: "pending", attempts: 1, frozenAt },
    retryAt: frozenAt + 6_000,
  });
  failDelivery(sim);
  sim.advance(2_000);
  // A late answer for the first attempt is not the second's.
  sim.send({
    source: "runtime",
    kind: "delivery_outcome",
    attempt: 1,
    outcome: "temporary_failure",
  });
  expect(retry()).toStrictEqual({
    delivery: { status: "pending", attempts: 2, frozenAt },
    retryAt: frozenAt + 2_000 + 4_000 + 4_000,
  });
  answerDelivery(sim, "delivered");
  expect(retry()).toStrictEqual({
    delivery: { status: "delivered", attempts: 2, frozenAt },
    retryAt: null,
  });
});

test("D27 · a permanent refusal stops delivery at once; the status is recorded with the Run", () => {
  const outcomes = (["permanent_refusal", "delivered"] as const).map((outcome) => {
    const sim = scenario();
    goLive(sim);
    sim.send({
      source: "browser",
      kind: "stop",
      cause: "participant_stopped",
    });
    settleEnding(sim);
    failDelivery(sim);
    sim.advance(2_000);
    answerDelivery(sim, outcome);
    sim.advance(30_000);

    return {
      phase: sim.stored().lifecycle.phase,
      status: sim.stored().lifecycle.delivery?.status,
      deliveries: sim.deliveries().length,
    };
  });

  expect(outcomes).toStrictEqual([
    { phase: "ended", status: "blocked", deliveries: 2 },
    { phase: "delivered", status: "delivered", deliveries: 2 },
  ]);
});

/** The steps that end a Run, then what the execution answers in Ending. */
type WarningScenario = Readonly<{
  build?: () => FakeSimulation;
  before: (sim: FakeSimulation) => void;
  answers: readonly Readonly<{
    operation: string;
    outcome: "done" | "failed" | "uncertain";
    timedOut?: boolean;
    settlement?: "settled" | "nothing_to_settle" | "ambiguous" | "transcription_failed";
  }>[];
  after?: (sim: FakeSimulation) => void;
}>;

function closeByTool(sim: FakeSimulation): void {
  sim.raw({
    type: "tool_call",
    callId: "call-1",
    name: "next_question",
    outputId: "out-1",
  });
  sim.raw({
    type: "tool_call",
    callId: "call-2",
    name: "next_question",
    outputId: "out-2",
  });
}

const stop = (sim: FakeSimulation) =>
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });

const warningScenarios = {
  "the last answer was ambiguous": {
    before: stop,
    answers: [
      {
        operation: "settle_last_answer",
        outcome: "done",
        settlement: "ambiguous",
      },
    ],
  },
  "the last answer did not settle": {
    before: stop,
    answers: [{ operation: "settle_last_answer", outcome: "failed" }],
  },
  "the last answer's transcription failed": {
    before: stop,
    answers: [
      {
        operation: "settle_last_answer",
        outcome: "done",
        settlement: "transcription_failed",
      },
    ],
  },
  "Ending's cutoff passed": {
    before: stop,
    answers: [],
    after: (sim) => sim.advance(10_000),
  },
  "the session closed with the answer pending": {
    before: stop,
    answers: [],
    after: (sim) => sim.raw({ type: "closed" }),
  },
  "the reply left to finish was cut short": {
    build: () => scenario({}, { ...fakeInput(), farewell: null }),
    before: (sim) => {
      sim.raw({
        type: "tool_call",
        callId: "call-1",
        name: "next_question",
        outputId: "out-1",
      });
      sim.raw({ type: "output_started", outputId: "out-2" });
      sim.raw({
        type: "tool_call",
        callId: "call-2",
        name: "next_question",
        outputId: "out-2",
      });
      stop(sim);
    },
    answers: [],
  },
  "later input was not discarded": {
    before: stop,
    answers: [{ operation: "discard_later_input", outcome: "failed" }],
  },
  "the reply was not cancelled": {
    before: stop,
    answers: [{ operation: "cancel_reply", outcome: "failed" }],
  },
  "the release failed": {
    before: stop,
    answers: [{ operation: "release_session", outcome: "failed" }],
  },
  "the release ran out of time": {
    before: stop,
    answers: [{ operation: "release_session", outcome: "failed", timedOut: true }],
  },
  "the release is uncertain": {
    before: stop,
    answers: [{ operation: "release_session", outcome: "uncertain" }],
  },
  "the provider failed while ending": {
    before: stop,
    answers: [],
    after: (sim) => sim.raw({ type: "failure", code: "x" }),
  },
  "the provider failed while closing": {
    before: (sim) => {
      closeByTool(sim);
      sim.raw({ type: "failure", code: "x" });
    },
    answers: [],
  },
  "closing's cutoff passed": {
    before: (sim) => {
      closeByTool(sim);
      sim.advance(10_000);
    },
    answers: [],
  },
  "a restart while live": {
    before: (sim) => sim.restart(),
    answers: [],
  },
  "a restart during closing": {
    before: (sim) => {
      closeByTool(sim);
      sim.restart();
    },
    answers: [],
  },
  "Stop during closing": {
    before: (sim) => {
      closeByTool(sim);
      stop(sim);
    },
    answers: [],
  },
} satisfies Readonly<Record<string, WarningScenario>>;

function warningsOf(scenarioSteps: WarningScenario): readonly string[] {
  const sim = (scenarioSteps.build ?? (() => scenario()))();
  goLive(sim);
  scenarioSteps.before(sim);

  for (const reply of scenarioSteps.answers) {
    const sent = sim
      .commands()
      .findLast(
        (command) => command.op === "ending_operation" && command.operation === reply.operation,
      );

    if (sent?.op !== "ending_operation") throw new Error(`${reply.operation} was not sent`);
    sim.raw({
      type: "operation_done",
      directiveId: sent.directiveId,
      outcome: reply.outcome,
      timedOut: reply.timedOut ?? false,
      settlement: reply.settlement ?? "settled",
    });
  }

  scenarioSteps.after?.(sim);
  settleEnding(sim);

  return sim.deliveries()[0]?.warnings ?? ["<not delivered>"];
}

/** Every warning Runtime declares, which the compiler holds to Runtime's list. */
const everyRuntimeWarning = {
  ambiguous_final_activity: true,
  final_input_may_be_incomplete: true,
  participant_transcription_failed: true,
  drain_timed_out: true,
  session_closed_with_pending_input: true,
  agent_output_not_fully_delivered: true,
  post_end_input_leaked: true,
  post_end_output_leaked: true,
  session_release_failed: true,
  session_release_timed_out: true,
  session_release_uncertain: true,
  session_close_unconfirmed: true,
  runtime_failed_during_finalization: true,
  closing_response_failed: true,
  closing_cutoff_exhausted: true,
  closing_recovery_uncertain: true,
  closing_interrupted: true,
} satisfies Record<RuntimeWarning, true>;

test("D22 · closing and Ending produce each warning in its scenario, and every warning Runtime declares", () => {
  const produced = Object.fromEntries(
    Object.entries(warningScenarios).map(([name, steps]) => [name, warningsOf(steps)]),
  );

  expect(produced).toStrictEqual({
    "the last answer was ambiguous": ["ambiguous_final_activity"],
    "the last answer did not settle": ["final_input_may_be_incomplete"],
    "the last answer's transcription failed": ["participant_transcription_failed"],
    "Ending's cutoff passed": [
      "drain_timed_out",
      "post_end_output_leaked",
      "final_input_may_be_incomplete",
      "post_end_input_leaked",
      "session_close_unconfirmed",
    ],
    "the session closed with the answer pending": [
      "final_input_may_be_incomplete",
      "session_closed_with_pending_input",
    ],
    "the reply left to finish was cut short": ["agent_output_not_fully_delivered"],
    "later input was not discarded": ["post_end_input_leaked"],
    "the reply was not cancelled": ["post_end_output_leaked"],
    "the release failed": ["session_release_failed"],
    "the release ran out of time": ["session_release_failed", "session_release_timed_out"],
    "the release is uncertain": ["session_release_uncertain"],
    "the provider failed while ending": [
      "runtime_failed_during_finalization",
      "post_end_output_leaked",
      "final_input_may_be_incomplete",
      "post_end_input_leaked",
      "session_release_failed",
    ],
    "the provider failed while closing": ["closing_response_failed"],
    "closing's cutoff passed": ["closing_cutoff_exhausted"],
    "a restart while live": ["final_input_may_be_incomplete"],
    "a restart during closing": ["closing_recovery_uncertain"],
    "Stop during closing": ["closing_interrupted"],
  });
  const names = new Set(Object.values(produced).flat());
  expect(Object.keys(everyRuntimeWarning).filter((warning) => !names.has(warning))).toStrictEqual(
    [],
  );
});
