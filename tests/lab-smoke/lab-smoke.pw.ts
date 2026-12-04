import { expect, test, type Response } from "@playwright/test";

// The Lab smoke test: Lab's page, Lab's Worker and Runtime as `pnpm dev` runs them, under
// `alchemy dev` on a local stage, with Runtime's Cascade stand-ins and no provider key (./run.ts).
// The page boots and shows Runtime's catalog, which names the key each other combination misses,
// and a Cascade interview on the stand-ins runs through Lab and Runtime, from Start to its result
// in Transcripts, on Chromium's fake microphone.

const isStart = (response: Response) =>
  new URL(response.url()).pathname === "/_api/runtime/runs" &&
  response.request().method() === "POST";

test("Lab boots without provider keys and runs an interview through Runtime", async ({ page }) => {
  await page.goto("/");

  // Runtime's catalog, read through Lab: Realtime needs OpenAI's key, which the stage does not set.
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  const realtime = page.locator('[data-lab-setting-option="original-interview-realtime"]');
  await expect(realtime).toContainText("(missing OPENAI_API_KEY)");
  await expect(realtime).toHaveAttribute("data-disabled", "");
  await page.locator('[data-lab-setting-option="original-interview-cascade"]').click();

  const start = page.waitForResponse(isStart);
  await page.getByTestId("lab-start-interview").click();
  const started = await start;
  expect(started.status()).toBe(200);
  const runId = started.headers()["x-lab-run-id"];

  if (runId === undefined) throw new Error("Lab allocated no Run");

  await expect(page.getByTestId("lab-interview")).toHaveAttribute("data-runtime-phase", "live", {
    timeout: 60_000,
  });
  await page.getByTestId("lab-finish-interview").click();
  await expect(page.getByTestId("lab-interview")).toHaveAttribute("data-runtime-phase", "ended", {
    timeout: 60_000,
  });

  // Runtime delivered the Run's result to Lab, which shows it with the Run.
  await page.getByTestId("lab-transcripts-tab").click();
  await page.locator(`[data-run-id="${runId}"]`).click();
  await expect(page.getByTestId("lab-terminal-outcome")).toHaveAttribute(
    "data-runtime-outcome",
    "completed",
  );
});
