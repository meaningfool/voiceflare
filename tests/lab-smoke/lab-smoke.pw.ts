import { expect, test as base } from "@playwright/test";

// The Lab smoke test: Lab's page, Lab's Worker and Runtime as `pnpm dev` runs them, under
// `alchemy dev` on a local stage, with no stand-in and no provider key (./run.ts). The page boots
// and reads Runtime's catalog through Lab: Runtime lists its one combination, Provider-led on
// Realtime, disabled for OpenAI's key, which the stage does not set, so the page offers no Start.
// The page shows the provider-led setup form, its farewell optional. The stack's harness tests run
// a Realtime Run end to end, on the stand-in at OpenAI's edge (stack/).

const realtimeCombinations = [{ id: "provider-led-realtime", name: "Provider-led · Realtime" }];

// Every test fails on an uncaught exception in the page or an error it logs to the console, even
// when the controls it checks still render.
const test = base.extend<{ pageErrors: void }>({
  pageErrors: [
    async ({ page }, provide) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(`Uncaught exception: ${error.message}`));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(`Console error: ${message.text()}`);
      });
      await provide();
      expect(errors, "The page threw no exception and logged no console error.").toEqual([]);
    },
    { auto: true },
  ],
});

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

  await page.keyboard.press("Escape");

  // The one setup form: instructions, loaded from Lab's prompt library and editable, the `finish`
  // tool's description, an optional farewell that starts blank (no farewell), the duration and the
  // closing's maximum duration.
  const instructions = page.locator("#live-prompt-editor");
  await expect(instructions).toBeVisible();
  await expect(instructions).toBeEnabled();
  await expect(instructions).toHaveValue(/\S/u);
  await expect(page.locator("#live-finish-description")).not.toHaveValue("");
  await expect(page.getByLabel("Farewell (optional)")).toHaveValue("");
  await expect(page.locator('[data-lab-run-setting="maxDurationMs"]')).toBeVisible();
  await expect(page.getByTestId("maximum-closing-duration")).toHaveValue("45");

  // With no combination Runtime can start, the page offers no Start.
  await expect(page.getByTestId("lab-start-interview")).toBeDisabled();
});
