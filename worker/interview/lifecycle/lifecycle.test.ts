import assert from "node:assert/strict";
import { test } from "vitest";
import {
  commandsSince,
  fakeInput,
  goLive,
  lastPass,
  scenario,
  settleEnding,
  type FakeSimulation,
} from "../run/scenario.testing.ts";
import { createLifecycle, lifecycleStep, timerAt, type LifecycleState } from "./lifecycle.ts";

const silent = { outputs: [], audioPlaying: false };

function liveLifecycle(): LifecycleState {
  const connected = lifecycleStep(
    createLifecycle({ timeLimitMs: 60_000, closingAllowanceMs: 10_000 }, 0),
    { kind: "event", event: { kind: "execution_connected", handle: "session-1" }, proposal: null },
    { now: 0, playback: silent },
  );

  return lifecycleStep(
    connected.state,
    { kind: "event", event: { kind: "browser_audio_ready" }, proposal: null },
    { now: 0, playback: silent },
  ).state;
}

/** Moves to the last step and asks for the next question there: the fake closes. */
function closeByTool(sim: FakeSimulation): void {
  sim.raw({ type: "tool_call", callId: "call-1", name: "next_question", outputId: "out-1" });
  sim.raw({ type: "tool_call", callId: "call-2", name: "next_question", outputId: "out-2" });
}

function playClosing(sim: FakeSimulation): void {
  sim.raw({ type: "output_started", outputId: "run:closing" });
  sim.raw({ type: "output_ended", outputId: "run:closing", text: "<farewell>" });
  sim.raw({ type: "output_played", outputId: "run:closing" });
}

test("R4 · the Lifecycle applies moves as proposed, whatever they are, and keeps the phase", () => {
  const output = lifecycleStep(
    liveLifecycle(),
    {
      kind: "proposal",
      proposal: { kind: "moves", moves: [{ any: "move" }, { another: "move" }] },
    },
    { now: 1_000, playback: silent },
  );

  assert.deepEqual(output.moves, [{ any: "move" }, { another: "move" }]);
  assert.equal(output.state.phase, "live");
  assert.deepEqual(output.directives, []);
});

test("R4 · a request changes the phase: close enters closing, fail enters Ending", () => {
  const closed = lifecycleStep(
    liveLifecycle(),
    {
      kind: "proposal",
      proposal: {
        kind: "request",
        request: { kind: "close", farewell: { kind: "none" } },
      },
    },
    { now: 1_000, playback: silent },
  );

  const failed = lifecycleStep(
    liveLifecycle(),
    { kind: "proposal", proposal: { kind: "request", request: { kind: "fail", cause: "x" } } },
    { now: 1_000, playback: silent },
  );

  assert.equal(closed.state.phase, "closing");
  assert.equal(failed.state.phase, "ending");
});

test("D4 · the first view sets up the call when the Run is created", () => {
  const sim = scenario();

  assert.deepEqual(sim.commands(), [
    {
      op: "connect",
      view: {
        stepLabel: "step-1",
        instructions: "<step 1>",
        tools: [{ name: "next_question", description: "<tool>" }],
        replyMode: "automatic",
      },
    },
  ]);
  assert.equal(sim.stored().lifecycle.phase, "starting");
});

test("D4 · the opening moves wait for browser audio and the execution, in either order", () => {
  const executionFirst = scenario();
  executionFirst.raw({ type: "connected", handle: "session-1" });
  assert.deepEqual(commandsSince(executionFirst, 1), []);
  executionFirst.send({ source: "browser", kind: "browser_audio_ready" });
  assert.deepEqual(commandsSince(executionFirst, 1), [{ op: "reply", outputId: "out-1" }]);

  const audioFirst = scenario();
  audioFirst.send({ source: "browser", kind: "browser_audio_ready" });
  assert.deepEqual(commandsSince(audioFirst, 1), []);
  audioFirst.raw({ type: "connected", handle: "session-1" });
  assert.deepEqual(commandsSince(audioFirst, 1), [{ op: "reply", outputId: "out-1" }]);
  assert.equal(audioFirst.stored().lifecycle.phase, "live");
});

test("D4 · the Design is dropped when the Run leaves live: later conversation events are recorded only", () => {
  const sim = scenario();
  goLive(sim);
  closeByTool(sim);
  sim.raw({ type: "tool_call", callId: "call-3", name: "next_question", outputId: "run:closing" });

  assert.deepEqual(lastPass(sim).report.stages, ["S1", "S4", "S5"]);
  assert.equal(sim.stored().record.toolCalls.at(-1)?.disposition, "not_live");
});

test("D4 · when the Design is dropped, its timers are cleared and its running tasks cancelled", () => {
  const sim = scenario({ nudgeAfterMs: 5_000, taskOnTurn: true });
  goLive(sim);
  sim.raw({ type: "turn_ended" });
  // The turn's automatic reply is out-2; its move to step 2 is out-3, which closes.
  sim.raw({ type: "tool_call", callId: "call-1", name: "next_question", outputId: "out-2" });
  sim.raw({ type: "tool_call", callId: "call-2", name: "next_question", outputId: "out-3" });
  sim.advance(5_000);

  assert.deepEqual(sim.taskOperations(), [
    { kind: "start", taskId: "check-1", taskKind: "check", input: "commit-1" },
    { kind: "cancel", taskId: "check-1" },
  ]);
  assert.equal(
    sim.passes().some((pass) => pass.report.event === "timer_fired:design"),
    false,
  );
});

test("D5 · close enters closing: input closes, the cutoff comes from the allowance, the farewell goes to the execution", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({ type: "tool_call", callId: "call-1", name: "next_question", outputId: "out-1" });
  sim.advance(5_000);
  const before = sim.commands().length;
  sim.raw({ type: "tool_call", callId: "call-2", name: "next_question", outputId: "out-2" });

  assert.deepEqual(
    commandsSince(sim, before).filter(({ op }) => op === "close_input" || op === "say"),
    [{ op: "close_input" }, { op: "say", outputId: "run:closing", text: "<farewell>" }],
  );
  const lifecycle = sim.stored().lifecycle;
  assert.equal(lifecycle.phase, "closing");
  assert.equal(lifecycle.inputClosed, true);
  assert.equal(timerAt(lifecycle, "ClosingCutoff"), 15_000);

  // Input is closed: the participant speaking over the farewell does not cut it.
  const afterClose = sim.commands().length;
  sim.raw({ type: "speech_started" });
  assert.deepEqual(commandsSince(sim, afterClose), []);
});

test("D6 · the time limit closes the Run if the Design answers close, otherwise ends it; both with timebox_reached", () => {
  const answered = scenario({ onTimeLimit: "close" });
  goLive(answered);
  answered.advance(60_000);
  const ignored = scenario({ onTimeLimit: "speak" });
  goLive(ignored);
  ignored.advance(60_000);

  assert.deepEqual(
    [answered, ignored].map((sim) => ({
      phase: sim.stored().lifecycle.phase,
      reason: sim.stored().lifecycle.end?.reason,
    })),
    [
      { phase: "closing", reason: "timebox_reached" },
      { phase: "ending", reason: "timebox_reached" },
    ],
  );
});

test("D2 · when the time limit takes the Run out of live, that pass's moves are dropped with the Design", () => {
  const sim = scenario({ onTimeLimit: "speak" });
  goLive(sim);
  const before = sim.commands().length;
  sim.advance(60_000);

  // The Design proposed to say "<nudge>"; only Ending's operations go out.
  assert.deepEqual(
    commandsSince(sim, before).map((command) => command.op),
    ["ending_operation", "ending_operation", "ending_operation", "ending_operation"],
  );
});

test("D12 · the end reason comes from what caused the end, never from the Design", () => {
  const ends = [
    {
      name: "Stop",
      run: (sim: FakeSimulation) =>
        sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" }),
    },
    { name: "tool", run: closeByToolAndFinish },
    { name: "time limit", run: (sim: FakeSimulation) => sim.advance(60_000) },
    { name: "provider", run: (sim: FakeSimulation) => sim.raw({ type: "failure", code: "x" }) },
  ];

  const results = ends.map(({ name, run }) => {
    const sim = scenario({ onTimeLimit: "speak" });
    goLive(sim);
    run(sim);
    settleEnding(sim);
    const delivered = sim.deliveries()[0];

    return { name, outcome: delivered?.outcome, endReason: delivered?.endReason };
  });

  assert.deepEqual(results, [
    { name: "Stop", outcome: "ended", endReason: "participant_stopped" },
    { name: "tool", outcome: "ended", endReason: "agent_requested_end" },
    { name: "time limit", outcome: "ended", endReason: "timebox_reached" },
    { name: "provider", outcome: "failed", endReason: "runtime_failed" },
  ]);
});

function closeByToolAndFinish(sim: FakeSimulation): void {
  closeByTool(sim);
  playClosing(sim);
  sim.advance(2_000);
}

test("D6 · D12 · a fail request in the time-limit pass fails the Run, whatever the cause it names", () => {
  const sim = scenario({ onTimeLimit: "fail" });
  goLive(sim);
  sim.advance(60_000);
  settleEnding(sim);

  assert.deepEqual(
    sim.deliveries().map(({ outcome, endReason }) => ({ outcome, endReason })),
    [{ outcome: "failed", endReason: "runtime_failed" }],
  );
});

test("D12 · the delivered result carries the outcome, the end reason, the warnings and the transcript", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({ type: "output_started", outputId: "out-1" });
  sim.raw({ type: "output_ended", outputId: "out-1", text: "<question one>" });
  sim.raw({ type: "output_played", outputId: "out-1" });
  sim.raw({ type: "turn_ended" });
  sim.raw({ type: "transcript", text: "<answer one>" });
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  settleEnding(sim, ["settle_last_answer"]);

  assert.deepEqual(sim.deliveries(), [
    {
      outcome: "ended",
      endReason: "participant_stopped",
      warnings: ["final_input_may_be_incomplete"],
      transcript: [
        {
          role: "interviewer",
          outputId: "out-1",
          step: "step-1",
          text: "<question one>",
          cut: false,
        },
        {
          role: "participant",
          commitId: "commit-1",
          step: "step-1",
          text: "<answer one>",
          ignored: false,
        },
        { role: "interviewer", outputId: "out-2", step: "step-1", text: "", cut: true },
      ],
      usage: { completeness: "complete", observations: [] },
    },
  ]);
  sim.send({ source: "runtime", kind: "delivery_outcome", attempt: 1, outcome: "delivered" });
  assert.equal(sim.stored().lifecycle.phase, "delivered");
});

test("R8 · D18 · closing ends two seconds after the final output played, not after close", () => {
  const sim = scenario();
  goLive(sim);
  closeByTool(sim);
  sim.advance(3_000);
  playClosing(sim);
  sim.advance(1_999);
  assert.equal(sim.stored().lifecycle.phase, "closing");
  sim.advance(1);
  settleEnding(sim);

  assert.equal(
    sim.passes().find((pass) => pass.report.event === "timer_fired:lifecycle:MarginEnd")?.at,
    5_000,
  );
  assert.deepEqual(
    sim.deliveries().map(({ endReason, warnings }) => ({ endReason, warnings })),
    [{ endReason: "agent_requested_end", warnings: [] }],
  );
});

test("R8 · the cutoff while the final output has not played ends the Run, keeps the reason and warns", () => {
  const sim = scenario();
  goLive(sim);
  closeByTool(sim);
  sim.advance(10_000);
  settleEnding(sim);

  assert.deepEqual(
    sim.deliveries().map(({ endReason, warnings }) => ({ endReason, warnings })),
    [{ endReason: "agent_requested_end", warnings: ["closing_cutoff_exhausted"] }],
  );
});

test("R8 · the cutoff during the margin ends the Run early without a warning", () => {
  const sim = scenario();
  goLive(sim);
  closeByTool(sim);
  sim.advance(9_000);
  playClosing(sim);
  sim.advance(1_000);
  settleEnding(sim);

  assert.equal(
    sim.passes().find((pass) => pass.report.event === "timer_fired:lifecycle:ClosingCutoff")?.at,
    10_000,
  );
  assert.deepEqual(
    sim.deliveries().map(({ endReason, warnings }) => ({ endReason, warnings })),
    [{ endReason: "agent_requested_end", warnings: [] }],
  );
});

test("R8 · Stop in closing keeps the reason; it warns only if the final output had not yet played", () => {
  const beforePlayed = scenario();
  goLive(beforePlayed);
  closeByTool(beforePlayed);
  beforePlayed.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  settleEnding(beforePlayed);

  const duringMargin = scenario();
  goLive(duringMargin);
  closeByTool(duringMargin);
  playClosing(duringMargin);
  duringMargin.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  settleEnding(duringMargin);

  assert.deepEqual(
    [...beforePlayed.deliveries(), ...duringMargin.deliveries()].map(({ endReason, warnings }) => ({
      endReason,
      warnings,
    })),
    [
      { endReason: "agent_requested_end", warnings: ["closing_interrupted"] },
      { endReason: "agent_requested_end", warnings: [] },
    ],
  );
});

test("S3 · with no farewell and the reply left to finish, the reply in flight is the final output", () => {
  const sim = scenario({}, { ...fakeInput(), farewell: null });
  goLive(sim);
  sim.raw({ type: "tool_call", callId: "call-1", name: "next_question", outputId: "out-1" });
  sim.raw({ type: "output_started", outputId: "out-2" });
  sim.raw({ type: "tool_call", callId: "call-2", name: "next_question", outputId: "out-2" });
  assert.equal(sim.stored().lifecycle.finalOutput?.outputId, "out-2");

  sim.raw({ type: "output_ended", outputId: "out-2", text: "<last reply>" });
  sim.raw({ type: "output_played", outputId: "out-2" });
  sim.advance(2_000);
  assert.equal(sim.stored().lifecycle.phase, "ending");
  assert.deepEqual(sim.stored().record.warnings, []);
});

test("D23 · a Run passes through starting, live, closing, ending, ended and delivered, and no other phase", () => {
  const sim = scenario();
  goLive(sim);
  closeByToolAndFinish(sim);
  settleEnding(sim);
  sim.send({ source: "runtime", kind: "delivery_outcome", attempt: 1, outcome: "delivered" });

  const phases = sim.writes().map((write) => write.lifecycle.phase);
  assert.deepEqual(
    phases.filter((phase, index) => phase !== phases[index - 1]),
    ["starting", "live", "closing", "ending", "ended", "delivered"],
  );
});
