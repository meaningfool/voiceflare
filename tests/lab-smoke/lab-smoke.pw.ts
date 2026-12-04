import { expect, test } from "@playwright/test";

// The Lab smoke test: Lab's page, Lab's Worker and Runtime as `pnpm dev` runs them, under
// `alchemy dev` on a local stage, with no stand-in and no provider key (./run.ts). The page boots
// and reads Runtime's catalog through Lab: Runtime lists Realtime's combinations only, each
// disabled for OpenAI's key, which the stage does not set, so the page offers no Start. The stack's
// harness tests run a Realtime Run end to end, on the stand-in at OpenAI's edge (stack/).

const realtimeCombinations = [
  "original-interview-realtime",
  "goodbye-interview-realtime",
  "questions-interview-realtime",
];

test("Lab boots without provider keys, lists Realtime's combinations as unavailable, and blocks Start", async ({
  page,
}) => {
  await page.goto("/");

  // Runtime's catalog, read through Lab.
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  const options = page.locator("[data-lab-setting-option]");
  await expect(options).toHaveCount(realtimeCombinations.length);

  for (const id of realtimeCombinations) {
    const option = page.locator(`[data-lab-setting-option="${id}"]`);
    await expect(option).toContainText("(missing OPENAI_API_KEY)");
    await expect(option).toHaveAttribute("data-disabled", "");
  }

  await expect(page.locator('[data-lab-setting-option$="-cascade"]')).toHaveCount(0);
  await page.keyboard.press("Escape");

  // With no combination Runtime can start, the page offers no Start.
  await expect(page.getByTestId("lab-start-interview")).toBeDisabled();
});
