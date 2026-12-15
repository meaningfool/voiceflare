import { expect, test as base } from "@playwright/test";
import { watchPageErrors } from "../pageErrors.ts";

// The Lab smoke test: Lab's page, Lab's Worker and Runtime as `pnpm dev` runs them, under
// `alchemy dev` on a local stage, with no provider key and Gemini Live on its stand-in at Google's
// edge (./run.ts). The page boots and reads Runtime's catalog through Lab: Runtime lists
// Provider-led on Realtime, which lacks OpenAI's key, which the stage does not set, and
// Provider-led on Gemini Live, which its stand-in needs no key for. Realtime stays selectable, so
// that its settings, read from the catalog, and the key its model lacks can be seen, with only
// Start disabled. The page shows the provider-led setup form, its farewell optional, and Gemini
// Live's settings panel, read from the catalog, and holds a whole Gemini Live call over
// `ws-media-v1` in Chromium, with its fake microphone, the settings chosen and the language. The
// stack's harness tests run a Realtime Run end to end, on the stand-in at OpenAI's edge (stack/).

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

test("Lab boots without provider keys, lists Provider-led · Realtime as missing its key, selects Provider-led · Gemini Live, and shows its setup form", async ({
  page,
}) => {
  await page.goto("/");

  // Runtime's catalog, read through Lab: every combination is selectable, one Runtime cannot
  // start too, named with the key it lacks.
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  const options = page.locator("[data-lab-setting-option]");
  await expect(options).toHaveCount(realtimeCombinations.length + 1);
  await expect(page.locator(`[data-lab-setting-option="${geminiLive.id}"]`)).toHaveText(
    geminiLive.name,
  );

  for (const { id, name } of realtimeCombinations) {
    const option = page.locator(`[data-lab-setting-option="${id}"]`);
    await expect(option).toContainText(`${name} (missing OPENAI_API_KEY)`);
    await expect(option).not.toHaveAttribute("data-disabled");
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
  await expect(page.getByTestId("lab-missing-keys")).toHaveCount(0);
  await expect(page.getByTestId("lab-start-interview")).toBeEnabled();
});

test("Lab lets Provider-led · Realtime be inspected without its key: its settings from Runtime's catalog, the key its model lacks, and Start disabled", async ({
  page,
}) => {
  await page.goto("/");
  const [realtime] = realtimeCombinations;

  if (realtime === undefined) throw new Error("The catalog lists Realtime");
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  await page.locator(`[data-lab-setting-option="${realtime.id}"]`).click();
  await expect(page.locator('[data-lab-run-setting="conversationSelection"]')).toContainText(
    realtime.name,
  );

  // Realtime's panel, from its provider's catalog entry: the values Runtime recommends, and every
  // reasoning effort its models take, `none` included.
  await expect(page.locator('[data-lab-run-setting="realtimeModel"]')).toHaveText(
    "gpt-realtime-2.1",
  );
  await expect(page.locator('[data-lab-run-setting="voice"]')).toHaveText("marin");
  await expect(page.locator("#output-token-cap")).toHaveValue("700");
  const reasoningEffort = page.locator('[data-lab-run-setting="reasoningEffort"]');
  await expect(reasoningEffort).toHaveText("low");
  await reasoningEffort.click();
  await expect(page.locator("[data-lab-setting-option]")).toHaveText([
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  await page.locator('[data-lab-setting-option="none"]').click();
  await expect(reasoningEffort).toHaveText("none");

  // The languages its provider supports.
  await page.locator('[data-lab-run-setting="language"]').click();
  await expect(page.locator("[data-lab-setting-option]")).toHaveText(["English", "French"]);
  await page.keyboard.press("Escape");

  // The key its model lacks, and Start alone disabled.
  await expect(page.getByTestId("lab-missing-keys")).toContainText("model: OPENAI_API_KEY");
  await expect(page.getByTestId("lab-start-interview")).toBeDisabled();
});

test("Lab holds a whole Gemini Live call over ws-media-v1 on its stand-in with the settings its panel chose: the agent's audio plays, End silences the page at once, and Lab records the Run ended on gemini-4-live", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  await page.locator(`[data-lab-setting-option="${geminiLive.id}"]`).click();

  // Gemini Live's panel replaces Realtime's, from its provider's catalog entry: its model, voice,
  // end-of-speech sensitivity and silence, at the values Runtime recommends.
  await expect(page.locator('[data-lab-run-setting="geminiModel"]')).toHaveText("gemini-4-live");
  const voice = page.locator('[data-lab-run-setting="geminiVoice"]');
  await expect(voice).toHaveText("Kore");
  await expect(page.locator('[data-lab-run-setting="endOfSpeechSensitivity"]')).toHaveText("Low");
  await expect(page.locator('[data-lab-run-setting="realtimeModel"]')).toHaveCount(0);
  const silence = page.getByLabel("Silence duration (ms)");
  await expect(silence).toHaveValue("2000");

  await voice.click();
  await page.locator('[data-lab-setting-option="Puck"]').click();
  await expect(voice).toHaveText("Puck");
  await silence.fill("1200");
  await page.locator('[data-lab-run-setting="language"]').click();
  await page.locator('[data-lab-setting-option="fr"]').click();

  const surface = page.getByTestId("lab-interview");
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/_api/runtime/runs",
  );
  await page.getByTestId("lab-start-interview").click();
  const start = await started;
  expect(start.status()).toBe(200);
  // The Start names every setting and the language.
  expect(start.request().postDataJSON()).toMatchObject({
    executionSettings: {
      model: "gemini-4-live",
      voice: "Puck",
      endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
      silenceDurationMs: 1_200,
    },
    language: "fr",
  });
  const runId = (await start.headerValue("X-Lab-Run-Id")) ?? "";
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

  // Lab keeps the model Runtime's Start reported, with no output cap.
  const stored = await page.request.get(`/_api/runs/${encodeURIComponent(runId)}`);
  expect(stored.status()).toBe(200);
  const run: unknown = await stored.json();
  expect(run).toMatchObject({ runId, executionModel: "gemini-4-live" });
  expect(run).not.toHaveProperty("maxOutputTokens");
});
