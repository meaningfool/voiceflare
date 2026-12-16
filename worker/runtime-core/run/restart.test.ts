import { expect, test } from "vitest";
import {
  commandsSince,
  fakeInput,
  goLive,
  passKinds,
  scenario,
  settleEnding,
} from "./scenario.testing.ts";

function endingOperation(directiveId: string, operation: string, attempt: number) {
  return {
    op: "ending_operation",
    directiveId,
    operation,
    attempt,
    handle: "session-1",
  };
}

test("R11 · D26 · each owner's timer is a typed value the clock delivers unchanged: the Lifecycle's stored through its codec, the Design's in memory and never stored", () => {
  const sim = scenario({ nudgeAfterMs: 5_000 });
  goLive(sim);
  sim.raw({ type: "turn_ended" });
  // Literal bodies, parsed from JSON because the tagged-construction rule refuses a `_tag` object.
  const timeLimit: unknown = JSON.parse('{ "_tag": "TimeLimit" }');
  const presenceGrace: unknown = JSON.parse('{ "_tag": "PresenceGrace" }');
  const nudge: unknown = JSON.parse('{ "_tag": "Nudge" }');
  expect(JSON.parse(JSON.stringify(sim.stored().lifecycle.timers))).toStrictEqual([
    { id: "TimeLimit", at: 60_000, body: timeLimit },
    { id: "PresenceGrace", at: 15_000, body: presenceGrace },
  ]);
  expect(sim.run().memory.clock.timers).toStrictEqual([
    { at: 5_000, timer: { id: "nudge-1", owner: "design", body: nudge } },
  ]);
  const before = sim.commands().length;
  sim.advance(4_999);
  expect(commandsSince(sim, before)).toStrictEqual([]);
  sim.advance(1);

  // The browser's presence report due at the same time comes after the timer.
  expect(passKinds(sim).slice(-2)).toStrictEqual(["timer_fired:design", "browser_presence_report"]);
  expect(commandsSince(sim, before)).toStrictEqual([{ op: "reply", outputId: "out-3" }]);
  expect(sim.writes().some((write) => JSON.stringify(write).includes("nudge-1"))).toBe(false);
});

test("R11 · a cleared timer never fires", () => {
  const sim = scenario({ nudgeAfterMs: 5_000 });
  goLive(sim);
  sim.raw({ type: "turn_ended" });
  sim.raw({ type: "transcript", text: "<answer>" });
  sim.advance(30_000);

  expect(passKinds(sim).includes("timer_fired:design")).toBe(false);
});

test("R12 · stored state is the Lifecycle and the Record as plain data, with the execution handle", () => {
  const sim = scenario({ nudgeAfterMs: 5_000 });
  goLive(sim);
  sim.raw({ type: "turn_ended" });
  const stored = sim.stored();

  expect(Object.keys(stored)).toStrictEqual(["lifecycle", "record"]);
  expect(JSON.parse(JSON.stringify(stored))).toStrictEqual(stored);
  expect(stored.lifecycle.executionHandle).toBe("session-1");
});

test("D14 · a restart while live ends the Run; a fresh Performer hangs up through the stored handle", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({ type: "output_started", outputId: "out-1" });
  const before = sim.commands().length;
  sim.restart();

  expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
  // The restart lost the playback state: nothing to cancel or stop, only what the handle allows.
  expect(commandsSince(sim, before)).toStrictEqual([
    endingOperation("ending:settle_last_answer#1", "settle_last_answer", 1),
    endingOperation("ending:discard_later_input#1", "discard_later_input", 1),
    endingOperation("ending:release_session#1", "release_session", 1),
  ]);
  settleEnding(sim, ["settle_last_answer", "discard_later_input"]);
  expect(
    sim.deliveries().map(({ outcome, endReason, warnings }) => ({
      outcome,
      endReason,
      warnings,
    })),
  ).toStrictEqual([
    {
      outcome: "failed",
      endReason: "runtime_failed",
      warnings: ["final_input_may_be_incomplete", "post_end_input_leaked"],
    },
  ]);
});

test("D14 · a restart while closing ends the Run, keeps the reason and warns closing_recovery_uncertain", () => {
  const sim = scenario();
  goLive(sim);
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
  sim.restart();
  settleEnding(sim);

  expect(
    sim.deliveries().map(({ endReason, warnings }) => ({ endReason, warnings })),
  ).toStrictEqual([
    {
      endReason: "agent_requested_end",
      warnings: ["closing_recovery_uncertain"],
    },
  ]);
});

test("D14 · a restart in Ending sends again, as the next attempt, only what the handle allows and was not done", () => {
  const sim = scenario();
  goLive(sim);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  sim.raw({
    type: "operation_done",
    directiveId: "ending:settle_last_answer#1",
    outcome: "done",
  });
  const before = sim.commands().length;
  sim.restart();

  // Cancelling out-1 needs the playback state the restart lost: it is settled as uncertain,
  // which leaves no warning.
  expect(commandsSince(sim, before)).toStrictEqual([
    endingOperation("ending:discard_later_input#2", "discard_later_input", 2),
    endingOperation("ending:release_session#2", "release_session", 2),
  ]);
  // An outcome for the first attempt no longer settles anything.
  sim.raw({
    type: "operation_done",
    directiveId: "ending:release_session#1",
    outcome: "done",
  });
  expect(sim.stored().lifecycle.phase).toBe("ending");
  settleEnding(sim);
  expect(
    sim.deliveries().map(({ endReason, warnings }) => ({ endReason, warnings })),
  ).toStrictEqual([{ endReason: "participant_stopped", warnings: [] }]);
});

test("D14 · D27 · a restart after the Run ended carries out nothing; the attempt it lost goes again, unchanged, when its retry falls due", () => {
  const sim = scenario();
  goLive(sim);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  settleEnding(sim);
  const before = sim.commands().length;
  sim.restart();
  expect(sim.deliveries().length).toBe(1);
  // Had the lost attempt failed at its 4 s bound, the next would go 2 s later.
  sim.advance(5_999);
  expect(sim.deliveries().length).toBe(1);
  sim.advance(1);

  expect(commandsSince(sim, before)).toStrictEqual([]);
  expect(sim.deliveries().length).toBe(2);
  expect(sim.deliveries()[1]).toStrictEqual(sim.deliveries()[0]);
});

test("D21 · a restart is handled before a time limit that fell due while the Runtime was down", () => {
  const sim = scenario();
  goLive(sim);
  const before = sim.commands().length;
  sim.restart(61_000);

  expect(passKinds(sim).at(-1)).toStrictEqual("restart");
  expect(sim.stored().lifecycle.end?.reason).toStrictEqual("runtime_failed");
  // Each operation is recorded as its first attempt and sent once, by the fresh Performer.
  expect(
    commandsSince(sim, before).map((command) =>
      command.op === "ending_operation" ? command.directiveId : command.op,
    ),
  ).toStrictEqual([
    "ending:settle_last_answer#1",
    "ending:discard_later_input#1",
    "ending:release_session#1",
  ]);
});

test("D21 · a restart in a closing whose last output is the reply left to finish ends with agent_output_not_fully_delivered", () => {
  const sim = scenario({}, { ...fakeInput(), farewell: null });
  goLive(sim);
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
  sim.restart();
  settleEnding(sim);

  expect(
    sim.deliveries().map(({ outcome, endReason, warnings }) => ({
      outcome,
      endReason,
      warnings,
    })),
  ).toStrictEqual([
    {
      outcome: "ended",
      endReason: "agent_requested_end",
      warnings: ["agent_output_not_fully_delivered"],
    },
  ]);
});

test("D21 · a restart in closing is handled before a closing cutoff that fell due meanwhile", () => {
  const sim = scenario();
  goLive(sim);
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
  sim.restart(30_000);
  settleEnding(sim);

  expect(
    sim.deliveries().map(({ endReason, warnings }) => ({ endReason, warnings })),
  ).toStrictEqual([
    {
      endReason: "agent_requested_end",
      warnings: ["closing_recovery_uncertain"],
    },
  ]);
});
