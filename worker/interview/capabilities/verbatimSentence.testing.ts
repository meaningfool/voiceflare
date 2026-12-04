/**
 * Test support: `verbatim_sentence`'s conformance tests (D25), run against every execution that
 * offers it.
 *
 * Piece: capabilities (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import assert from "node:assert/strict";
import { stepsInput, type ConformanceCase } from "./conformance.testing.ts";
import { sentenceDesign } from "./designs.testing.ts";

export const verbatimSentenceConformance: readonly ConformanceCase[] = [
  {
    name: "a sentence the Design speaks while live is said as written, with no model reply",
    check(harness) {
      const run = harness.run(sentenceDesign, stepsInput);
      run.goLive();
      run.participantTurn("<answer>");

      assert.deepEqual(run.sentences(), ["<sentence>"]);
      assert.deepEqual(run.replies(), []);
    },
  },
];
