import assert from "node:assert/strict";
import { test } from "vitest";
import { sample } from "./api/inputSamples.testing.ts";
import { designHarness } from "./api/harness.testing.ts";
import { goodbyeDesign } from "./goodbye/design.ts";
import { originalDesign } from "./original/design.ts";

const finish = {
  name: "finish_interview",
  description: "Sample finish description.",
};

test("D7 · each design's view gives the model its input's instructions and tool descriptions unchanged", () => {
  const original = designHarness(originalDesign, sample("original-interview-input/v1"));
  const goodbye = designHarness(goodbyeDesign, sample("goodbye-interview-input/v1"));
  const views = [original.view(), goodbye.view()];

  assert.deepEqual(views, [
    {
      stepLabel: "interviewing",
      instructions: "Sample interviewing instructions.",
      tools: [finish],
    },
    {
      stepLabel: "interviewing",
      instructions: "Sample interviewing instructions.",
      tools: [finish],
    },
  ]);
});
