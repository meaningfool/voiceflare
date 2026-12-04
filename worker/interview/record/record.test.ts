import assert from "node:assert/strict";
import { test } from "vitest";
import { goLive, scenario, settleEnding } from "../run/scenario.testing.ts";

test("D12 · D14 · late provider facts after the Run ended change neither the frozen result nor what a restart delivers again", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({ type: "output_started", outputId: "out-1" });
  sim.raw({ type: "output_ended", outputId: "out-1", text: "<question>" });
  sim.raw({ type: "output_played", outputId: "out-1" });
  sim.raw({ type: "turn_ended" });
  sim.raw({ type: "transcript", text: "<answer>" });
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  settleEnding(sim);
  const frozen = sim.stored().record;
  sim.raw(
    { type: "output_ended", outputId: "out-2", text: "<late words>" },
    { type: "turn_ended" },
    { type: "transcript", text: "<late answer>" },
    {
      type: "tool_call",
      callId: "call-9",
      name: "next_question",
      outputId: "out-2",
    },
  );
  const { transcript, toolCalls, warnings } = sim.stored().record;
  assert.deepEqual(
    { transcript, toolCalls, warnings },
    {
      transcript: frozen.transcript,
      toolCalls: frozen.toolCalls,
      warnings: frozen.warnings,
    },
  );
  sim.restart();
  // The attempt in flight was lost with the Runtime: it goes again when its retry falls due (D27).
  sim.advance(6_000);

  assert.equal(sim.deliveries().length, 2);
  assert.deepEqual(sim.deliveries()[1], sim.deliveries()[0]);
  assert.deepEqual(sim.deliveries()[0]?.transcript, [
    {
      role: "interviewer",
      outputId: "out-1",
      step: "step-1",
      text: "<question>",
      cut: false,
    },
    {
      role: "participant",
      commitId: "commit-1",
      step: "step-1",
      text: "<answer>",
      ignored: false,
    },
    {
      role: "interviewer",
      outputId: "out-2",
      step: "step-1",
      text: "",
      cut: true,
    },
  ]);
});
