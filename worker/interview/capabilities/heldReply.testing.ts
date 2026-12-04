/**
 * Test support: `held_reply`'s conformance tests (D25), run against every execution that offers
 * it.
 *
 * Piece: capabilities (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import assert from "node:assert/strict";
import { stepsInput, type ConformanceCase } from "./conformance.testing.ts";
import { heldDesign } from "./designs.testing.ts";

export const heldReplyConformance: readonly ConformanceCase[] = [
  {
    name: "a turn's end in a held step starts no reply; the Design's speak starts one, from the view current then",
    check(harness) {
      const run = harness.run(heldDesign, stepsInput);
      run.goLive();
      run.participantTurn("<answer 1>");

      assert.deepEqual(
        run.replies().map(({ instructions }) => instructions),
        ["<step 2>"],
      );
    },
  },
];
