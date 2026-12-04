import assert from "node:assert/strict";
import { test } from "vitest";
import { automaticReply } from "../capabilities/automaticReply.ts";
import { heldReply } from "../capabilities/heldReply.ts";
import { toolCalls } from "../capabilities/toolCalls.ts";
import { noTimers, propose, Schema, type Design } from "../designs/api/design.ts";
import { FakeTimer, fakeDesign } from "../designs/api/fakeDesign.testing.ts";
import { fakeExecution } from "../executions/contract/fakeExecution.testing.ts";
import { fakeInput, goLive, scenario, scenarioOf, settleEnding } from "./scenario.testing.ts";
import { simulate } from "./simulation.testing.ts";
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
    {
      kind: "moves",
      moves: [{ kind: "start_task", taskId: "t", taskKind: "undeclared", input: null }],
    },
    {
      kind: "moves",
      moves: [{ kind: "speak", source: { kind: "sentence", text: "" }, inFlight: "cut" }],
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

test("D7 · X10 · a view carrying anything beyond the base fields and its capabilities' fields is a fault and fails the Run", () => {
  const sim = scenario({ fault: { on: "participant_turn_ended", kind: "invalid_view" } });
  goLive(sim);
  sim.raw({ type: "turn_ended" });

  assert.equal(sim.stored().lifecycle.end?.reason, "runtime_failed");
  const [diagnostic, ...others] = sim.stored().record.diagnostics;
  assert.deepEqual(others, []);
  assert.equal(diagnostic?.stage, "view");
  assert.match(diagnostic?.message ?? "", /voice/u);
});

const held = [heldReply] as const;

/**
 * Fields known only at run time, as an open record: the view below passes the compiler, which
 * reads its `replyMode` literal, and this spread replaces it.
 */
const automaticAtRunTime = Schema.decodeUnknownSync(
  Schema.Record(Schema.String, Schema.Literal("automatic")),
)({ replyMode: "automatic" });

/** A held design whose step, after a turn, says the automatic reply mode it does not require. */
const wrongReplyMode: Design<number, null, typeof held> = {
  name: "wrong-reply-mode",
  input: { version: "wrong-reply-mode/test", schema: Schema.Null },
  declarations: {
    requires: held,
    taskKinds: [],
    timers: noTimers,
    timeLimitMs: () => 60_000,
    closingAllowanceMs: () => 10_000,
  },
  start: () => ({ state: 0, opening: [] }),
  on: (turns, event) => ({
    state: event.kind === "participant_turn_ended" ? turns + 1 : turns,
    proposal: propose(),
  }),
  view: (turns) =>
    turns === 0
      ? { stepLabel: "held", instructions: "<held>", replyMode: "held" }
      : { stepLabel: "after", instructions: "<after>", replyMode: "held", ...automaticAtRunTime },
};

test("D7 · a design that requires no reply mode is refused at Start, and each step's reply mode must be one its design requires", () => {
  const noReplyMode: Design<number, null, readonly [typeof toolCalls]> = {
    ...wrongReplyMode,
    name: "no-reply-mode",
    declarations: { ...wrongReplyMode.declarations, requires: [toolCalls] },
    view: () => ({ stepLabel: "tools", instructions: "<tools>", tools: [] }),
  };

  const refused = startRun({ design: noReplyMode, execution: fakeExecution, input: null, now: 0 });
  assert.deepEqual(refused, { kind: "refused", cause: "reply_mode" });

  const sim = simulate({ design: wrongReplyMode, execution: fakeExecution, input: null, now: 0 });
  goLive(sim);
  assert.equal(sim.stored().lifecycle.phase, "live");
  sim.raw({ type: "turn_ended" });
  assert.equal(sim.stored().lifecycle.end?.reason, "runtime_failed");
  assert.deepEqual(
    sim.stored().record.diagnostics.map(({ stage, message }) => ({
      stage,
      replyMode: message.includes("replyMode"),
    })),
    [{ stage: "view", replyMode: true }],
  );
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

test("D25 · a start is refused when the execution lacks a capability the design requires", () => {
  const started = startRun({
    design: fakeDesign(),
    execution: { ...fakeExecution, capabilities: [automaticReply] },
    input: fakeInput(),
    now: 0,
  });

  assert.deepEqual(started, {
    kind: "refused",
    cause: "capabilities",
    missing: ["tool_calls", "verbatim_sentence"],
  });
});
