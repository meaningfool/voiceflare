import { expect, test } from "vitest";
import { deepFreeze } from "../designs/api/design.ts";
import { runNextPass } from "./pass.ts";
import {
  commandsSince,
  fakeInput,
  goLive,
  lastPass,
  passKinds,
  scenario,
} from "./scenario.testing.ts";

test("R1 · an overdue deadline is handled before the outside event waiting in the inbox", () => {
  const sim = scenario({ onTimeLimit: "close" }, { ...fakeInput(), timeLimitMs: 10_000 });
  goLive(sim);
  // No presence report runs a pass meanwhile: the turn waits in the inbox until the deadline.
  sim.presence(null);
  sim.enqueue({ kind: "raw", raw: { type: "turn_ended" } });
  sim.advance(10_000);

  expect(passKinds(sim).slice(-2)).toStrictEqual([
    "timer_fired:lifecycle:TimeLimit",
    "participant_turn_ended",
  ]);
  // The turn arrived after the time limit closed the Run: the Design never hears it.
  expect(lastPass(sim).report.stages).toStrictEqual(["S1", "S4", "S5"]);
});

test("R1 · the other events of one raw message wait at the front, before later arrivals, one pass each", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({ type: "output_started", outputId: "out-1" });
  const before = sim.passes().length;
  sim.enqueue(
    {
      kind: "raw",
      raw: {
        type: "batch",
        messages: [
          {
            type: "tool_call",
            callId: "call-1",
            name: "next_question",
            outputId: "out-1",
          },
          {
            type: "output_ended",
            outputId: "out-1",
            text: "<said before the move>",
          },
        ],
      },
    },
    {
      kind: "event",
      event: { source: "browser", kind: "stop", cause: "participant_stopped" },
    },
  );
  sim.drain();

  expect(passKinds(sim).slice(before)).toStrictEqual(["tool_call", "output_ended", "stop"]);
});

test("R2 · each event visits the stages its route table row names", () => {
  const sim = scenario();
  sim.raw({ type: "connected", handle: "session-1" });
  expect(lastPass(sim).report.stages).toStrictEqual(["S1", "S3", "S4", "S5"]);
  sim.send({ source: "browser", kind: "browser_audio_ready" });
  expect(lastPass(sim).report.stages).toStrictEqual(["S3", "S4", "S5"]);
  sim.raw({ type: "turn_ended" });
  expect(lastPass(sim).report.stages).toStrictEqual(["S1", "S2", "S3", "S4", "S5"]);
  sim.raw({ type: "speech_started" });
  expect(lastPass(sim).report.stages).toStrictEqual(["S1", "S4", "S5"]);
  sim.raw({ type: "ack", procedureId: "procedure-1" });
  expect(lastPass(sim).report.stages).toStrictEqual(["S1", "S4", "S5"]);
  sim.send({
    source: "browser",
    kind: "browser_presence_report",
    mediaPresent: false,
  });
  expect(lastPass(sim).report.stages).toStrictEqual(["S3", "S5"]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  expect(lastPass(sim).report.stages).toStrictEqual(["S3", "S4", "S5"]);
  sim.send({
    source: "runtime",
    kind: "delivery_outcome",
    attempt: 1,
    outcome: "temporary_failure",
  });
  expect(lastPass(sim).report.stages).toStrictEqual(["S3", "S5"]);
});

test("R3 · a pass is a function of the Run, the entry and the time, and changes neither", () => {
  const sim = scenario();
  goLive(sim);
  sim.enqueue({
    kind: "raw",
    raw: {
      type: "tool_call",
      callId: "call-1",
      name: "next_question",
      outputId: "out-1",
    },
  });
  const run = sim.run();
  deepFreeze(run);

  const first = runNextPass(run, 1_000);
  const second = runNextPass(run, 1_000);

  expect(first).not.toBeNull();
  expect(JSON.stringify(second?.write)).toStrictEqual(JSON.stringify(first?.write));
  expect(second?.act).toStrictEqual(first?.act);
  expect(second?.report).toStrictEqual(first?.report);
});

test("D1 · the warning the Lifecycle raises in a pass is in the Record of that pass's write", () => {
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
  const writesBefore = sim.writes().length;
  sim.advance(10_000);

  const cutoffWrite = sim
    .writes()
    .slice(writesBefore)
    .find((write) => write.lifecycle.phase === "ending");

  expect(cutoffWrite?.record.warnings).toStrictEqual(["closing_cutoff_exhausted"]);
});

test("S2 · the view the Design computes for an event reaches Carry out in the same pass", () => {
  const sim = scenario();
  goLive(sim);
  const before = sim.commands().length;
  sim.raw({
    type: "tool_call",
    callId: "call-1",
    name: "next_question",
    outputId: "out-1",
  });

  expect(
    commandsSince(sim, before).filter((command) => command.op === "update_session"),
  ).toStrictEqual([
    {
      op: "update_session",
      view: {
        stepLabel: "step-2",
        instructions: "<step 2>",
        tools: [{ name: "next_question", description: "<tool>" }],
      },
    },
  ]);
});

test("S4 · Carry out reads the phase: a turn that ends while starting starts no reply", () => {
  const sim = scenario();
  sim.raw({ type: "connected", handle: "session-1" });
  sim.raw({ type: "turn_ended" });
  expect(commandsSince(sim, 1)).toStrictEqual([]);
  sim.send({ source: "browser", kind: "browser_audio_ready" });

  // Only the opening, once live.
  expect(commandsSince(sim, 1)).toStrictEqual([{ op: "reply", outputId: "out-1" }]);
});

test("D15 · a pass that changes nothing stored writes nothing", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({ type: "output_started", outputId: "out-1" });
  expect(lastPass(sim).wrote).toBe(false);
  sim.raw({ type: "ack", procedureId: "procedure-1" });
  expect(lastPass(sim).wrote).toBe(false);
  sim.raw({ type: "output_ended", outputId: "out-1", text: "<question one>" });
  expect(lastPass(sim).wrote).toBe(true);
});

test("R5 · the Design hears nothing before the Run is live", () => {
  const sim = scenario();
  sim.raw({ type: "connected", handle: "session-1" });
  sim.raw({ type: "turn_ended" });

  expect(lastPass(sim).report.stages).toStrictEqual(["S1", "S4", "S5"]);
});

test("R5 · a tool call from a cut output, or for a tool not offered, is recorded and not heard", () => {
  const sim = scenario();
  goLive(sim);
  // The move to step 2 asks for out-2; the participant speaking over it cuts it.
  sim.raw({
    type: "tool_call",
    callId: "call-1",
    name: "next_question",
    outputId: "out-1",
  });
  sim.raw({ type: "speech_started" });
  sim.raw({
    type: "tool_call",
    callId: "call-2",
    name: "next_question",
    outputId: "out-2",
  });
  expect(lastPass(sim).report.stages).toStrictEqual(["S1", "S4", "S5"]);
  // The turn's automatic reply is out-3, in step 2, which offers no `lookup`.
  sim.raw({ type: "turn_ended" });
  sim.raw({
    type: "tool_call",
    callId: "call-3",
    name: "lookup",
    outputId: "out-3",
  });
  expect(lastPass(sim).report.stages).toStrictEqual(["S1", "S4", "S5"]);

  expect(sim.stored().record.toolCalls).toStrictEqual([
    {
      callId: "call-1",
      name: "next_question",
      outputId: "out-1",
      step: "step-1",
      disposition: "to_design",
    },
    {
      callId: "call-2",
      name: "next_question",
      outputId: "out-2",
      step: "step-2",
      disposition: "cut_output",
    },
    {
      callId: "call-3",
      name: "lookup",
      outputId: "out-3",
      step: "step-2",
      disposition: "not_offered",
    },
  ]);
});

test("S5 · X7 · participant words are filed at their commit, under its step, whenever their text arrives", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({ type: "output_started", outputId: "out-1" });
  sim.raw({ type: "output_ended", outputId: "out-1", text: "<question one>" });
  sim.raw({ type: "output_played", outputId: "out-1" });
  sim.raw({ type: "turn_ended" });
  sim.raw({
    type: "tool_call",
    callId: "call-1",
    name: "next_question",
    outputId: "out-2",
  });
  // Both arrive after the move to step 2. The answer was committed before out-2 existed.
  sim.raw({ type: "output_ended", outputId: "out-2", text: "<reply>" });
  sim.raw({ type: "transcript", text: "<answer one>" });

  expect(sim.stored().record.transcript).toStrictEqual([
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
      text: "<reply>",
      cut: false,
    },
  ]);
});
