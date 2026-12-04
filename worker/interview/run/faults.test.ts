import assert from "node:assert/strict";
import { test } from "vitest";
import { noTimers } from "../designs/api/design.ts";
import { FakeTimer, fakeDesign } from "../designs/api/fakeDesign.testing.ts";
import { fakeExecution } from "../executions/contract/fakeExecution.testing.ts";
import { fakeInput, goLive, scenario, scenarioOf, settleEnding } from "./scenario.testing.ts";
import { startRun } from "./start.ts";

test("X10 · an exception in the Design fails the Run and is kept in diagnostics", () => {
  const sim = scenario({ fault: { on: "participant_turn_ended", kind: "throw" } });
  goLive(sim);
  sim.raw({ type: "turn_ended" });
  settleEnding(sim);

  assert.deepEqual(sim.stored().record.diagnostics, [
    { kind: "design_fault", stage: "on", message: "fake design threw" },
  ]);
  assert.deepEqual(
    sim.deliveries().map(({ outcome, endReason }) => ({ outcome, endReason })),
    [{ outcome: "failed", endReason: "runtime_failed" }],
  );
});

test("X10 · a proposal outside the closed lists fails the Run in the same pass", () => {
  // Each of these passes the compiler; the checks at run time refuse them.
  const sneaked = {
    kind: "close",
    farewell: { kind: "none" },
    reason: "x",
  } as const;

  const malformed: readonly ReturnType<ReturnType<typeof fakeDesign>["on"]>["proposal"][] = [
    {
      kind: "moves",
      moves: [
        {
          kind: "set_timer",
          timer: { id: "t", body: FakeTimer.cases.Nudge.make({}) },
          afterMs: Number.NaN,
        },
      ],
    },
    { kind: "moves", moves: [{ kind: "cut", outputId: "" }] },
    { kind: "request", request: { kind: "close", farewell: { kind: "sentence", text: "" } } },
    { kind: "request", request: sneaked },
  ];

  const outcomes = malformed.map((proposal) => {
    const base = fakeDesign();

    const sim = scenarioOf({
      ...base,
      on: (state, event, input) =>
        event.kind === "participant_turn_ended"
          ? { state, proposal }
          : base.on(state, event, input),
    });

    goLive(sim);
    sim.raw({ type: "turn_ended" });

    return {
      phase: sim.stored().lifecycle.phase,
      reason: sim.stored().lifecycle.end?.reason,
      faults: sim.stored().record.diagnostics.map(({ stage }) => stage),
      timers: sim.run().memory.clock.timers.length,
    };
  });

  const failed = { phase: "ending", reason: "runtime_failed", faults: ["on"], timers: 0 };
  assert.deepEqual(outcomes, [failed, failed, failed, failed]);
});

test("D26 · X10 · a timer whose body is not of the design's declared timer type fails the Run", () => {
  const base = fakeDesign({ nudgeAfterMs: 5_000 });
  const sim = scenarioOf({ ...base, declarations: { ...base.declarations, timers: noTimers } });
  goLive(sim);
  sim.raw({ type: "turn_ended" });

  assert.equal(sim.stored().lifecycle.end?.reason, "runtime_failed");
  assert.deepEqual(sim.stored().record.diagnostics, [
    {
      kind: "design_fault",
      stage: "on",
      message: "moves.0.timer.body: not_the_declared_timer_type",
    },
  ]);
  assert.equal(sim.run().memory.clock.timers.length, 0);
});

test("X10 · a fault while the Design is created fails the Run before it starts", () => {
  const throwing = {
    ...fakeDesign(),
    start: () => {
      throw new Error("cannot start");
    },
  };

  const sim = scenarioOf(throwing);

  assert.deepEqual(sim.commands(), []);
  assert.equal(sim.stored().lifecycle.phase, "ended");
  assert.deepEqual(sim.stored().record.diagnostics, [
    { kind: "design_fault", stage: "start", message: "cannot start" },
  ]);
  assert.deepEqual(
    sim.deliveries().map(({ outcome, endReason }) => ({ outcome, endReason })),
    [{ outcome: "failed", endReason: "runtime_failed" }],
  );
});

test("X10 · opening moves outside the closed list fail the Run before it starts", () => {
  const base = fakeDesign();

  const sim = scenarioOf({
    ...base,
    start: (input) => ({
      ...base.start(input),
      opening: [
        {
          kind: "set_timer",
          timer: { id: "t", body: FakeTimer.cases.Nudge.make({}) },
          afterMs: -1,
        },
      ],
    }),
  });

  assert.equal(sim.stored().lifecycle.phase, "ended");
  assert.deepEqual(
    sim.stored().record.diagnostics.map(({ stage }) => stage),
    ["start"],
  );
});

test("D7 · X10 · a view carrying anything beyond the minimal view's fields is a fault and fails the Run", () => {
  const sim = scenario({ fault: { on: "participant_turn_ended", kind: "invalid_view" } });
  goLive(sim);
  sim.raw({ type: "turn_ended" });

  assert.equal(sim.stored().lifecycle.end?.reason, "runtime_failed");
  const [diagnostic, ...others] = sim.stored().record.diagnostics;
  assert.deepEqual(others, []);
  assert.equal(diagnostic?.stage, "view");
  assert.match(diagnostic?.message ?? "", /voice/u);
});

test("R6 · the Design gets the input frozen; writing to it is a fault that fails the Run", () => {
  const sim = scenario({ fault: { on: "participant_turn_ended", kind: "write_input" } });
  goLive(sim);
  sim.raw({ type: "turn_ended" });

  assert.equal(sim.stored().lifecycle.end?.reason, "runtime_failed");
  assert.deepEqual(
    sim.stored().record.diagnostics.map(({ stage }) => stage),
    ["on"],
  );
});

test("D11 · an input the design's strict contract does not accept refuses the start", () => {
  const refusals = [
    { ...fakeInput(), extra: "<not in the contract>" },
    { ...fakeInput(), steps: [] },
  ].map((input) => {
    const started = startRun({ design: fakeDesign(), execution: fakeExecution, input, now: 0 });

    // Where the contract refused it; the wording is the schema library's.
    return started.kind === "refused" && started.cause === "input"
      ? started.problems.map((problem) => problem.split(":")[0])
      : started.kind;
  });

  assert.deepEqual(refusals, [["extra"], ["steps"]]);
});
