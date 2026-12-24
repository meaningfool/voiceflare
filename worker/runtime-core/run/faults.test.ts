import { expect, test } from "vitest";
import { noTimers } from "../designs/api/design.ts";
import { FakeTimer, fakeDesign } from "../designs/api/fakeDesign.testing.ts";
import { fakeExecution } from "../executions/contract/fakeExecution.testing.ts";
import { fakeInput, goLive, scenario, scenarioOf, settleEnding } from "./scenario.testing.ts";
import { startRun } from "./start.ts";

test("an exception in the Design fails the Run and is kept in diagnostics", () => {
  const sim = scenario({
    fault: { on: "participant_turn_ended", kind: "throw" },
  });
  goLive(sim);
  sim.raw({ type: "turn_ended" });
  settleEnding(sim);

  expect(sim.stored().record.diagnostics).toStrictEqual([
    { kind: "design_fault", stage: "on", message: "fake design threw" },
  ]);
  expect(sim.deliveries().map(({ outcome, endReason }) => ({ outcome, endReason }))).toStrictEqual([
    { outcome: "failed", endReason: "runtime_failed" },
  ]);
});

test("a proposal outside the closed lists fails the Run in the same pass", () => {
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
    {
      kind: "request",
      request: { kind: "close", farewell: { kind: "sentence", text: "" } },
    },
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

  const failed = {
    phase: "ending",
    reason: "runtime_failed",
    faults: ["on"],
    timers: 0,
  };
  expect(outcomes).toStrictEqual([failed, failed, failed, failed]);
});

test("a timer whose body is not of the design's declared timer type fails the Run", () => {
  const base = fakeDesign({ nudgeAfterMs: 5_000 });
  const sim = scenarioOf({
    ...base,
    declarations: { ...base.declarations, timers: noTimers },
  });
  goLive(sim);
  sim.raw({ type: "turn_ended" });

  expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
  expect(sim.stored().record.diagnostics).toStrictEqual([
    {
      kind: "design_fault",
      stage: "on",
      message: "moves.0.timer.body: not_the_declared_timer_type",
    },
  ]);
  expect(sim.run().memory.clock.timers.length).toBe(0);
});

test("a fault while the Design is created fails the Run before it starts", () => {
  const throwing = {
    ...fakeDesign(),
    start: () => {
      throw new Error("cannot start");
    },
  };

  const sim = scenarioOf(throwing);

  expect(sim.commands()).toStrictEqual([]);
  expect(sim.stored().lifecycle.phase).toBe("ended");
  expect(sim.stored().record.diagnostics).toStrictEqual([
    { kind: "design_fault", stage: "start", message: "cannot start" },
  ]);
  expect(sim.deliveries().map(({ outcome, endReason }) => ({ outcome, endReason }))).toStrictEqual([
    { outcome: "failed", endReason: "runtime_failed" },
  ]);
});

test("opening moves outside the closed list fail the Run before it starts", () => {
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

  expect(sim.stored().lifecycle.phase).toBe("ended");
  expect(sim.stored().record.diagnostics.map(({ stage }) => stage)).toStrictEqual(["start"]);
});

test("a view carrying anything beyond the minimal view's fields is a fault and fails the Run", () => {
  const sim = scenario({
    fault: { on: "participant_turn_ended", kind: "invalid_view" },
  });
  goLive(sim);
  sim.raw({ type: "turn_ended" });

  expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
  const [diagnostic, ...others] = sim.stored().record.diagnostics;
  expect(others).toStrictEqual([]);
  expect(diagnostic?.stage).toBe("view");
  expect(diagnostic?.message ?? "").toMatch(/voice/u);
});

test("the Design gets the input frozen; writing to it is a fault that fails the Run", () => {
  const sim = scenario({
    fault: { on: "participant_turn_ended", kind: "write_input" },
  });
  goLive(sim);
  sim.raw({ type: "turn_ended" });

  expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
  expect(sim.stored().record.diagnostics.map(({ stage }) => stage)).toStrictEqual(["on"]);
});

test("an input the design's strict contract does not accept refuses the start", () => {
  const refusals = [
    { ...fakeInput(), extra: "<not in the contract>" },
    { ...fakeInput(), steps: [] },
  ].map((input) => {
    const started = startRun({
      design: fakeDesign(),
      execution: fakeExecution,
      input,
      now: 0,
    });

    // Where the contract refused it; the wording is the schema library's.
    return started.kind === "refused" && started.cause === "input"
      ? started.problems.map((problem) => problem.split(":")[0])
      : started.kind;
  });

  expect(refusals).toStrictEqual([["extra"], ["steps"]]);
});

test("an observation from a design that does not declare observing, or a turn decision outside its closed record, fails the Run in the same pass, and no decision is reported", () => {
  const base = fakeDesign();

  /** The fake design, answering a turn's end with this step instead. */
  const answering = (
    step: Omit<ReturnType<typeof base.on>, "state">,
  ): ReturnType<typeof fakeDesign> => ({
    ...base,
    on: (state, event, input) =>
      event.kind === "participant_turn_ended" ? { ...step, state } : base.on(state, event, input),
  });

  const outcomes = [
    answering({
      proposal: {
        kind: "moves",
        moves: [
          {
            kind: "observe",
            observationId: "o",
            questions: { done: { kind: "boolean", description: "<done>" } },
          },
        ],
      },
    }),
    answering({
      proposal: { kind: "moves", moves: [] },
      decision: { step: "", turn: -1, source: "deterministic", outcome: "stay" },
    }),
  ].map((design) => {
    const sim = scenarioOf(design);
    goLive(sim);
    sim.raw({ type: "turn_ended" });

    return {
      reason: sim.stored().lifecycle.end?.reason,
      faults: sim
        .stored()
        .record.diagnostics.map(({ stage, message }) => [stage, message.split(":")[0]]),
      decisions: sim.passes().flatMap(({ report }) => (report.decision === null ? [] : [report])),
    };
  });

  expect(outcomes).toStrictEqual([
    { reason: "runtime_failed", faults: [["on", "moves.0"]], decisions: [] },
    { reason: "runtime_failed", faults: [["on", "step"]], decisions: [] },
  ]);
});
