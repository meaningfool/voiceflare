/**
 * Test support: `automatic_reply`'s conformance tests (D25), run against every execution that
 * offers it.
 *
 * Piece: capabilities (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import assert from "node:assert/strict";
import { stepsInput, type ConformanceCase } from "./conformance.testing.ts";
import { perTurnDesign } from "./designs.testing.ts";

export const automaticReplyConformance: readonly ConformanceCase[] = [
  {
    name: "X1 · D8 · a turn's end in an automatic step starts a reply from the view the model already had; the Design's change applies from the next reply",
    check(harness) {
      const run = harness.run(perTurnDesign, stepsInput);
      run.goLive();
      run.participantTurn("<answer 1>");
      run.participantTurn("<answer 2>");

      assert.deepEqual(
        run.replies().map(({ instructions }) => instructions),
        ["<step 1>", "<step 2>"],
      );
    },
  },
];
