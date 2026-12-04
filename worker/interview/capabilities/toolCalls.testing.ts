/**
 * Test support: `tool_calls`' conformance tests (D25), run against every execution that offers
 * it.
 *
 * Piece: capabilities (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import assert from "node:assert/strict";
import { stepsInput, type ConformanceCase } from "./conformance.testing.ts";
import { toolDesign } from "./designs.testing.ts";

export const toolCallsConformance: readonly ConformanceCase[] = [
  {
    name: "X4 · the view's tools reach the model; a call its reply's view offered reaches the Design and is answered before the next reply; one it did not offer is recorded only",
    check(harness) {
      const run = harness.run(toolDesign, stepsInput);
      run.goLive();
      run.callTool("finish_interview");
      run.callTool("next_question");

      assert.deepEqual(run.replies(), [
        { instructions: "<step 1>", tools: ["next_question"], unansweredCalls: 0 },
        { instructions: "<step 2>", tools: ["next_question"], unansweredCalls: 0 },
      ]);
      assert.deepEqual(run.toolCalls(), [
        { name: "finish_interview", disposition: "not_offered" },
        { name: "next_question", disposition: "to_design" },
      ]);
    },
  },
];
