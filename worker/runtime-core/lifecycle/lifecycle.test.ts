import { expect, test } from "vitest";
import {
  commandsSince,
  fakeInput,
  goLive,
  lastPass,
  scenario,
  settleEnding,
  type FakeSimulation,
} from "../run/scenario.testing.ts";
import { fakeDesign } from "../designs/api/fakeDesign.testing.ts";
import { fakeExecution } from "../executions/contract/fakeExecution.testing.ts";
import { simulate } from "../run/simulation.testing.ts";
import { createLifecycle, lifecycleStep, timerAt, type LifecycleState } from "./lifecycle.ts";

const silent = { outputs: [], audioPlaying: false };

function liveLifecycle(): LifecycleState {
  const connected = lifecycleStep(
    createLifecycle({ timeLimitMs: 60_000, closingAllowanceMs: 10_000, silenceLimitMs: null }, 0),
    {
      kind: "event",
      event: { kind: "execution_connected", handle: "session-1" },
      proposal: null,
    },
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

function playClosing(sim: FakeSimulation): void {
  sim.raw({ type: "output_started", outputId: "run:closing" });
  sim.raw({
    type: "output_ended",
    outputId: "run:closing",
    text: "<farewell>",
  });
  sim.raw({ type: "output_played", outputId: "run:closing" });
}

test("the Lifecycle applies moves as proposed, whatever they are, and keeps the phase", () => {
  const output = lifecycleStep(
    liveLifecycle(),
    {
      kind: "proposal",
      proposal: {
        kind: "moves",
        moves: [{ any: "move" }, { another: "move" }],
      },
    },
    { now: 1_000, playback: silent },
  );

  expect(output.moves).toStrictEqual([{ any: "move" }, { another: "move" }]);
  expect(output.state.phase).toBe("live");
  expect(output.directives).toStrictEqual([]);
});

test("a request changes the phase: close enters closing, fail enters Ending", () => {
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
    {
      kind: "proposal",
      proposal: { kind: "request", request: { kind: "fail", cause: "x" } },
    },
    { now: 1_000, playback: silent },
  );

  expect(closed.state.phase).toBe("closing");
  expect(failed.state.phase).toBe("ending");
});

test("the first view sets up the call when the Run is created", () => {
  const sim = scenario();

  expect(sim.commands()).toStrictEqual([
    {
      op: "connect",
      view: {
        stepLabel: "step-1",
        instructions: "<step 1>",
        tools: [{ name: "next_question", description: "<tool>" }],
      },
    },
  ]);
  expect(sim.stored().lifecycle.phase).toBe("starting");
});

test("the opening moves wait for browser audio and the execution, in either order", () => {
  const executionFirst = scenario();
  executionFirst.raw({ type: "connected", handle: "session-1" });
  expect(commandsSince(executionFirst, 1)).toStrictEqual([]);
  executionFirst.send({ source: "browser", kind: "browser_audio_ready" });
  expect(commandsSince(executionFirst, 1)).toStrictEqual([{ op: "reply", outputId: "out-1" }]);

  const audioFirst = scenario();
  audioFirst.send({ source: "browser", kind: "browser_audio_ready" });
  expect(commandsSince(audioFirst, 1)).toStrictEqual([]);
  audioFirst.raw({ type: "connected", handle: "session-1" });
  expect(commandsSince(audioFirst, 1)).toStrictEqual([{ op: "reply", outputId: "out-1" }]);
  expect(audioFirst.stored().lifecycle.phase).toBe("live");
});

test("the Design is dropped when the Run leaves live: later conversation events are recorded only", () => {
  const sim = scenario();
  goLive(sim);
  closeByTool(sim);
  sim.raw({
    type: "tool_call",
    callId: "call-3",
    name: "next_question",
    outputId: "run:closing",
  });

  expect(lastPass(sim).report.stages).toStrictEqual(["S1", "S4", "S5"]);
  expect(sim.stored().record.toolCalls.at(-1)?.disposition).toBe("not_live");
});

test("when the Design is dropped, its timers are cleared", () => {
  const sim = scenario({ nudgeAfterMs: 5_000 });
  goLive(sim);
  sim.raw({ type: "turn_ended" });
  // The turn's automatic reply is out-2; its move to step 2 is out-3, which closes.
  sim.raw({
    type: "tool_call",
    callId: "call-1",
    name: "next_question",
    outputId: "out-2",
  });
  sim.raw({
    type: "tool_call",
    callId: "call-2",
    name: "next_question",
    outputId: "out-3",
  });
  sim.advance(5_000);

  expect(sim.passes().some((pass) => pass.report.event === "timer_fired:design")).toBe(false);
});

test("close enters closing: input closes, the cutoff comes from the allowance, the farewell goes to the execution", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({
    type: "tool_call",
    callId: "call-1",
    name: "next_question",
    outputId: "out-1",
  });
  sim.advance(5_000);
  const before = sim.commands().length;
  sim.raw({
    type: "tool_call",
    callId: "call-2",
    name: "next_question",
    outputId: "out-2",
  });

  expect(
    commandsSince(sim, before).filter(({ op }) => op === "close_input" || op === "say"),
  ).toStrictEqual([
    { op: "close_input" },
    { op: "say", outputId: "run:closing", text: "<farewell>" },
  ]);
  const lifecycle = sim.stored().lifecycle;
  expect(lifecycle.phase).toBe("closing");
  expect(lifecycle.inputClosed).toBe(true);
  expect(timerAt(lifecycle, "ClosingCutoff")).toBe(15_000);

  // Input is closed: the participant speaking over the farewell does not cut it.
  const afterClose = sim.commands().length;
  sim.raw({ type: "speech_started" });
  expect(commandsSince(sim, afterClose)).toStrictEqual([]);
});

test("the time limit closes the Run if the Design answers close, otherwise ends it; both with timebox_reached", () => {
  const answered = scenario({ onTimeLimit: "close" });
  goLive(answered);
  answered.advance(60_000);
  const ignored = scenario({ onTimeLimit: "speak" });
  goLive(ignored);
  ignored.advance(60_000);

  expect(
    [answered, ignored].map((sim) => ({
      phase: sim.stored().lifecycle.phase,
      reason: sim.stored().lifecycle.end?.reason,
    })),
  ).toStrictEqual([
    { phase: "closing", reason: "timebox_reached" },
    { phase: "ending", reason: "timebox_reached" },
  ]);
});

test("when the time limit takes the Run out of live, that pass's moves are dropped with the Design", () => {
  const sim = scenario({ onTimeLimit: "speak" });
  goLive(sim);
  const before = sim.commands().length;
  sim.advance(60_000);

  // The Design proposed to say "<nudge>"; only Ending's operations go out.
  expect(commandsSince(sim, before).map((command) => command.op)).toStrictEqual([
    "ending_operation",
    "ending_operation",
    "ending_operation",
    "ending_operation",
  ]);
});

test("the end reason comes from what caused the end, never from the Design", () => {
  const ends = [
    {
      name: "Stop",
      run: (sim: FakeSimulation) =>
        sim.send({
          source: "browser",
          kind: "stop",
          cause: "participant_stopped",
        }),
    },
    { name: "tool", run: closeByToolAndFinish },
    { name: "time limit", run: (sim: FakeSimulation) => sim.advance(60_000) },
    {
      name: "provider",
      run: (sim: FakeSimulation) => sim.raw({ type: "failure", code: "x" }),
    },
  ];

  const results = ends.map(({ name, run }) => {
    const sim = scenario({ onTimeLimit: "speak" });
    goLive(sim);
    run(sim);
    settleEnding(sim);
    const delivered = sim.deliveries()[0];

    return {
      name,
      outcome: delivered?.outcome,
      endReason: delivered?.endReason,
    };
  });

  expect(results).toStrictEqual([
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

test("a fail request in the time-limit pass fails the Run, whatever the cause it names", () => {
  const sim = scenario({ onTimeLimit: "fail" });
  goLive(sim);
  sim.advance(60_000);
  settleEnding(sim);

  expect(sim.deliveries().map(({ outcome, endReason }) => ({ outcome, endReason }))).toStrictEqual([
    { outcome: "failed", endReason: "runtime_failed" },
  ]);
});

test("the delivered result carries the outcome, the end reason, the warnings and the transcript", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({ type: "output_started", outputId: "out-1" });
  sim.raw({ type: "output_ended", outputId: "out-1", text: "<question one>" });
  sim.raw({ type: "output_played", outputId: "out-1" });
  sim.raw({ type: "turn_ended" });
  sim.raw({ type: "transcript", text: "<answer one>" });
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  settleEnding(sim, ["settle_last_answer"]);

  expect(sim.deliveries()).toStrictEqual([
    {
      outcome: "ended",
      endReason: "participant_stopped",
      warnings: ["final_input_may_be_incomplete"],
      transcript: [
        {
          role: "agent",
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
        {
          role: "agent",
          outputId: "out-2",
          step: "step-1",
          text: "",
          cut: true,
        },
      ],
      usage: { completeness: "complete", observations: [] },
    },
  ]);
  sim.send({
    source: "runtime",
    kind: "delivery_outcome",
    attempt: 1,
    outcome: "delivered",
  });
  expect(sim.stored().lifecycle.phase).toBe("delivered");
});

test("closing ends two seconds after the final output played, not after close", () => {
  const sim = scenario();
  goLive(sim);
  closeByTool(sim);
  sim.advance(3_000);
  playClosing(sim);
  sim.advance(1_999);
  expect(sim.stored().lifecycle.phase).toBe("closing");
  sim.advance(1);
  settleEnding(sim);

  expect(
    sim.passes().find((pass) => pass.report.event === "timer_fired:lifecycle:MarginEnd")?.at,
  ).toBe(5_000);
  expect(
    sim.deliveries().map(({ endReason, warnings }) => ({ endReason, warnings })),
  ).toStrictEqual([{ endReason: "agent_requested_end", warnings: [] }]);
});

test("the cutoff while the final output has not played ends the Run, keeps the reason and warns", () => {
  const sim = scenario();
  goLive(sim);
  closeByTool(sim);
  sim.advance(10_000);
  settleEnding(sim);

  expect(
    sim.deliveries().map(({ endReason, warnings }) => ({ endReason, warnings })),
  ).toStrictEqual([
    {
      endReason: "agent_requested_end",
      warnings: ["closing_cutoff_exhausted"],
    },
  ]);
});

test("the cutoff during the margin ends the Run early without a warning", () => {
  const sim = scenario();
  goLive(sim);
  closeByTool(sim);
  sim.advance(9_000);
  playClosing(sim);
  sim.advance(1_000);
  settleEnding(sim);

  expect(
    sim.passes().find((pass) => pass.report.event === "timer_fired:lifecycle:ClosingCutoff")?.at,
  ).toBe(10_000);
  expect(
    sim.deliveries().map(({ endReason, warnings }) => ({ endReason, warnings })),
  ).toStrictEqual([{ endReason: "agent_requested_end", warnings: [] }]);
});

test("Stop in closing keeps the reason; it warns only if the final output had not yet played", () => {
  const beforePlayed = scenario();
  goLive(beforePlayed);
  closeByTool(beforePlayed);
  beforePlayed.send({
    source: "browser",
    kind: "stop",
    cause: "participant_stopped",
  });
  settleEnding(beforePlayed);

  const duringMargin = scenario();
  goLive(duringMargin);
  closeByTool(duringMargin);
  playClosing(duringMargin);
  duringMargin.send({
    source: "browser",
    kind: "stop",
    cause: "participant_stopped",
  });
  settleEnding(duringMargin);

  expect(
    [...beforePlayed.deliveries(), ...duringMargin.deliveries()].map(({ endReason, warnings }) => ({
      endReason,
      warnings,
    })),
  ).toStrictEqual([
    { endReason: "agent_requested_end", warnings: ["closing_interrupted"] },
    { endReason: "agent_requested_end", warnings: [] },
  ]);
});

test("S3 · with no farewell and the reply left to finish, the reply in flight is the final output", () => {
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
  expect(sim.stored().lifecycle.finalOutput?.outputId).toBe("out-2");

  sim.raw({ type: "output_ended", outputId: "out-2", text: "<last reply>" });
  sim.raw({ type: "output_played", outputId: "out-2" });
  sim.advance(2_000);
  expect(sim.stored().lifecycle.phase).toBe("ending");
  expect(sim.stored().record.warnings).toStrictEqual([]);
});

test("a Run passes through starting, live, closing, ending, ended and delivered, and no other phase", () => {
  const sim = scenario();
  goLive(sim);
  closeByToolAndFinish(sim);
  settleEnding(sim);
  sim.send({
    source: "runtime",
    kind: "delivery_outcome",
    attempt: 1,
    outcome: "delivered",
  });

  const phases = sim.writes().map((write) => write.lifecycle.phase);
  expect(phases.filter((phase, index) => phase !== phases[index - 1])).toStrictEqual([
    "starting",
    "live",
    "closing",
    "ending",
    "ended",
    "delivered",
  ]);
});

/** A Run of the fake design on the fake execution whose Start set a silence limit. */
function silenceLimited(silenceLimitMs: number): FakeSimulation {
  return simulate({
    design: fakeDesign(),
    execution: fakeExecution,
    input: fakeInput(),
    silenceLimitMs,
    now: 0,
  });
}

test("a silence limit starts when the Run goes live, and the participant's first speech clears it for good", () => {
  const sim = silenceLimited(20_000);
  expect(timerAt(sim.stored().lifecycle, "SilenceLimit")).toBeNull();
  sim.advance(3_000);
  goLive(sim);
  expect(timerAt(sim.stored().lifecycle, "SilenceLimit")).toBe(23_000);
  sim.advance(10_000);
  sim.raw({ type: "speech_started" });
  expect(timerAt(sim.stored().lifecycle, "SilenceLimit")).toBeNull();
  // Speaking again changes nothing stored.
  sim.raw({ type: "speech_started" });
  expect(lastPass(sim).wrote).toBe(false);
  sim.advance(30_000);
  expect(sim.stored().lifecycle.phase).toBe("live");
});

test("a silence limit due at the time limit comes after it: the Design hears the time limit, and the Run ends with timebox_reached", () => {
  const sim = silenceLimited(60_000);
  goLive(sim);
  sim.advance(60_000);
  expect(sim.stored().lifecycle.phase).toBe("closing");
  expect(sim.stored().lifecycle.end?.reason).toBe("timebox_reached");
});

test("closing clears the silence limit: the closing's own reason ends the Run", () => {
  const sim = silenceLimited(20_000);
  goLive(sim);
  closeByTool(sim);
  expect(sim.stored().lifecycle.phase).toBe("closing");
  expect(timerAt(sim.stored().lifecycle, "SilenceLimit")).toBeNull();
  playClosing(sim);
  sim.advance(2_000);
  settleEnding(sim);
  expect(sim.stored().lifecycle.end?.reason).toBe("agent_requested_end");
});

test("a silence limit that runs out while live ends the Run through Ending with participant_silent", () => {
  const sim = silenceLimited(20_000);
  goLive(sim);
  sim.advance(20_000);
  expect(sim.stored().lifecycle.phase).toBe("ending");
  settleEnding(sim);
  expect(sim.stored().lifecycle.end).toMatchObject({
    reason: "participant_silent",
    outcome: "ended",
    interrupted: true,
  });
  expect(sim.deliveries().map((result) => result.endReason)).toEqual(["participant_silent"]);
});
