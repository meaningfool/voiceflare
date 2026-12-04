import assert from "node:assert/strict";
import { test } from "vitest";
import { fakeExecution } from "../executions/contract/fakeExecution.testing.ts";
import { defaultRealtime } from "../executions/realtime/performer.ts";
import { simulate } from "../run/simulation.testing.ts";
import { startRun } from "../run/start.ts";
import { markedDesign, markerCapability, unmarkedDesign } from "./marker.testing.ts";

const input = { instructions: "<instructions>", marker: "<marker>" };

/** The fake execution, which hands the provider the whole view, offering the test capability. */
const offering = {
  ...fakeExecution,
  capabilities: [...fakeExecution.capabilities, markerCapability],
};

test("E7 · Realtime · a design requiring a capability Realtime does not offer is refused at Start", () => {
  const started = startRun({ design: markedDesign, execution: defaultRealtime, input, now: 0 });

  assert.deepEqual(started, { kind: "refused", cause: "capabilities", missing: ["test_marker"] });
});

test("E7 · paired with an execution that offers it, the capability's view field reaches the model", () => {
  const sim = simulate({ design: markedDesign, execution: offering, input, now: 0 });

  assert.deepEqual(sim.commands(), [
    {
      op: "connect",
      view: {
        stepLabel: "marked",
        instructions: "<instructions>",
        marker: "<marker>",
        replyMode: "automatic",
      },
    },
  ]);
});

test("E7 · X10 · a view carrying the field of a capability its design does not require fails the Run, whatever the execution offers", () => {
  const sim = simulate({ design: unmarkedDesign, execution: offering, input, now: 0 });

  assert.equal(sim.stored().lifecycle.phase, "ended");
  assert.deepEqual(
    sim.stored().record.diagnostics.map(({ stage }) => stage),
    ["view"],
  );
  assert.deepEqual(sim.commands(), []);
});
