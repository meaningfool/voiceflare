import assert from "node:assert/strict";
import { test } from "vitest";
import { withFarewell, withoutFarewell } from "./api/inputSamples.testing.ts";
import { designHarness } from "./api/harness.testing.ts";
import { providerLedDesign } from "./providerLed/design.ts";

test("D7 · provider-led's view gives the model its input's instructions and one finish tool, with or without a farewell", () => {
  const views = [withoutFarewell, withFarewell].map((input) =>
    designHarness(providerLedDesign, input).view(),
  );

  const view = {
    stepLabel: "conversation",
    instructions: "Sample instructions.",
    tools: [{ name: "finish", description: "Sample finish description." }],
  };

  assert.deepEqual(views, [view, view]);
});
