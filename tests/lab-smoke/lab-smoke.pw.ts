import { expect, test } from "@playwright/test";

// The Lab smoke test: Lab's page, Lab's Worker and Runtime as `pnpm dev` runs them, under
// `alchemy dev` on a local stage, with no stand-in and no provider key (./run.ts). The page boots
// and reads Runtime's catalog through Lab: Runtime lists its one combination, Provider-led on
// Realtime, disabled for OpenAI's key, which the stage does not set, so the page offers no Start.
// The page shows the provider-led setup form, its farewell optional. The stack's harness tests run
// a Realtime Run end to end, on the stand-in at OpenAI's edge (stack/).

const realtimeCombinations = [{ id: "provider-led-realtime", name: "Provider-led · Realtime" }];

test("Lab boots without provider keys, lists Provider-led · Realtime as unavailable, shows its setup form, and blocks Start", async ({
  page,
}) => {
  await page.goto("/");

  // Runtime's catalog, read through Lab.
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  const options = page.locator("[data-lab-setting-option]");
  await expect(options).toHaveCount(realtimeCombinations.length);

  for (const { id, name } of realtimeCombinations) {
    const option = page.locator(`[data-lab-setting-option="${id}"]`);
    await expect(option).toContainText(`${name} (missing OPENAI_API_KEY)`);
    await expect(option).toHaveAttribute("data-disabled", "");
  }

  await expect(page.locator('[data-lab-setting-option$="-cascade"]')).toHaveCount(0);
  await page.keyboard.press("Escape");

  // The one setup form: instructions, the `finish` tool's description, an optional farewell that
  // starts blank (no farewell), the duration and the closing's maximum duration.
  await expect(page.locator("#live-prompt-editor")).toBeVisible();
  await expect(page.locator("#live-finish-description")).not.toHaveValue("");
  await expect(page.getByLabel("Farewell (optional)")).toHaveValue("");
  await expect(page.locator('[data-lab-run-setting="maxDurationMs"]')).toBeVisible();
  await expect(page.getByTestId("maximum-closing-duration")).toHaveValue("45");

  // With no combination Runtime can start, the page offers no Start.
  await expect(page.getByTestId("lab-start-interview")).toBeDisabled();
});
