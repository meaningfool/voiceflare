import { expect, test as base } from "@playwright/test";
import { watchPageErrors } from "../pageErrors.ts";

// The Lab smoke test: Lab's page, Lab's Worker and Runtime as `pnpm dev` runs them, under
// `alchemy dev` on a local stage, with no provider key and Gemini Live on its stand-in at Google's
// edge (./run.ts). The page boots and reads Runtime's catalog through Lab: Runtime lists
// Provider-led on Realtime, disabled for OpenAI's key, which the stage does not set, and
// Provider-led on Gemini Live, which its stand-in needs no key for. The page shows the provider-led
// setup form, its farewell optional, and holds a whole Gemini Live call over `ws-media-v1` in
// Chromium, with its fake microphone. The stack's harness tests run a Realtime Run end to end, on
// the stand-in at OpenAI's edge (stack/).

const realtimeCombinations = [{ id: "provider-led-realtime", name: "Provider-led · Realtime" }];

const geminiLive = { id: "provider-led-gemini-live", name: "Provider-led · Gemini Live" };

// Every test fails on an uncaught exception in the page, an error it logs to the console, a
// response with an error status or a failed request, even when the controls it checks still render.
const test = base.extend<{ pageErrors: void }>({
  pageErrors: [
    async ({ page }, provide) => {
      const { errors } = watchPageErrors(page);
      await provide();
      expect(errors, "The page reported no error.").toEqual([]);
    },
    { auto: true },
  ],
});

test("Lab boots without provider keys, lists Provider-led · Realtime as unavailable, selects Provider-led · Gemini Live, and shows its setup form", async ({
  page,
}) => {
  await page.goto("/");

  // Runtime's catalog, read through Lab.
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  const options = page.locator("[data-lab-setting-option]");
  await expect(options).toHaveCount(realtimeCombinations.length + 1);
  await expect(page.locator(`[data-lab-setting-option="${geminiLive.id}"]`)).toHaveText(
    geminiLive.name,
  );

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

  // The page selects the one combination Runtime can start.
  await expect(page.locator('[data-lab-run-setting="conversationSelection"]')).toContainText(
    geminiLive.name,
  );
});

test("Lab holds a whole Gemini Live call over ws-media-v1 on its stand-in: the agent's audio plays, End silences the page at once, and Lab records the Run ended", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  await page.locator(`[data-lab-setting-option="${geminiLive.id}"]`).click();
  await expect(page.getByTestId("gemini-live-settings")).toBeVisible();

  const surface = page.getByTestId("lab-interview");
  await page.getByTestId("lab-start-interview").click();
  await expect(surface).toHaveAttribute("data-runtime-phase", "live", { timeout: 30_000 });

  // The opening plays in the page: its playback element, fed by the agent's audio.
  const playback = page.locator("audio");
  await expect(playback).toHaveCount(1);
  await expect
    .poll(
      () =>
        playback.evaluate((element) =>
          "currentTime" in element ? Number(element.currentTime) : 0,
        ),
      { timeout: 10_000 },
    )
    .toBeGreaterThan(0);

  // End: the page silences its playback at once, before Runtime answers.
  await page.getByTestId("lab-finish-interview").click();
  await expect(playback).toHaveCount(0);
  await expect(surface).toHaveAttribute("data-runtime-phase", "ended", { timeout: 30_000 });
});
