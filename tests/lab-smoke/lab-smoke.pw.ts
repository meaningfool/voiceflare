import { expect, test as base } from "@playwright/test";
import { request as httpRequest } from "node:http";
import { watchPageErrors } from "../pageErrors.ts";
import { prepareDirectRun, readTimeline, type DirectRunStart } from "../voice/lab.ts";

// The Lab smoke test: Lab's page, Lab's Worker and Runtime as `pnpm dev` runs them, under
// `alchemy dev` on a local stage, with no provider key and Gemini Live on its stand-in at Google's
// edge (./run.ts). The page boots and reads Runtime's catalog through Lab: Runtime lists
// Provider-led on Realtime, which lacks OpenAI's key, which the stage does not set, Provider-led on
// Gemini Live, which its stand-in needs no key for, and Provider-led and Ordered steps on Cascade,
// which lack the keys of each part's providers: Soniox's or Gradium's for speech, Cerebras's or
// OpenAI's for the model, and, for ordered steps, a decision model's. Realtime and Cascade stay
// selectable, so that their settings, read from the catalog, and the keys their parts lack can be
// seen, with only Start disabled; Cascade's parts can each be switched to their second provider,
// whose settings, voices in the language and key show. Ordered steps shows its ordered-step editor
// and starter, a fourth Cascade picker for its decision model and no saved prompt, while
// Provider-led on Cascade keeps its three pickers and its blank farewell. The page shows the
// provider-led setup form, its farewell optional, and Gemini Live's settings panel, read
// from the catalog, and holds a whole Gemini Live call over `ws-media-v1` in Chromium, its audio
// paced at real time, with its fake microphone, the settings chosen and the language. Lab's direct
// runner (`/?mode=direct`) holds the same call from a raw JSON Start, through the voice suite's
// helper (../voice/lab.ts), with no form editor. Lab serves the page and its built files only to a
// loopback Host on its port. The stack's harness tests run Realtime and Cascade Runs end to end,
// on their stand-ins (stack/).

const realtimeCombinations = [{ id: "provider-led-realtime", name: "Provider-led · Realtime" }];

const cascade = { id: "provider-led-cascade", name: "Provider-led · Cascade" };

const orderedSteps = { id: "ordered-steps-cascade", name: "Ordered steps · Cascade" };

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
  await expect(options).toHaveCount(realtimeCombinations.length + 3);
  await expect(page.locator(`[data-lab-setting-option="${geminiLive.id}"]`)).toHaveText(
    geminiLive.name,
  );

  for (const { id, name } of realtimeCombinations) {
    const option = page.locator(`[data-lab-setting-option="${id}"]`);
    await expect(option).toContainText(`${name} (missing OPENAI_API_KEY)`);
    await expect(option).not.toHaveAttribute("data-disabled");
  }

  const cascadeOption = page.locator(`[data-lab-setting-option="${cascade.id}"]`);
  await expect(cascadeOption).toHaveText(
    `${cascade.name} (missing SONIOX_API_KEY or GRADIUM_API_KEY; CEREBRAS_API_KEY or OPENAI_API_KEY)`,
  );
  await expect(cascadeOption).not.toHaveAttribute("data-disabled");

  // Ordered steps names the keys its parts lack too, which its decision model's providers decide.
  const orderedStepsOption = page.locator(`[data-lab-setting-option="${orderedSteps.id}"]`);
  await expect(orderedStepsOption).toContainText(`${orderedSteps.name} (missing SONIOX_API_KEY`);
  await expect(orderedStepsOption).not.toHaveAttribute("data-disabled");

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

/** Lab's status for a GET of `path` at `origin` that names `host` as its `Host`. */
const statusWithHost = (origin: string, path: string, host: string) =>
  new Promise<number>((resolve, reject) => {
    const asked = httpRequest(new URL(path, origin), { headers: { Host: host } }, (answered) => {
      answered.resume();
      resolve(answered.statusCode ?? 0);
    });
    asked.once("error", reject);
    asked.end();
  });

test("Lab serves its page's built files only to a loopback Host on its port, as it answers its API", async ({
  page,
  baseURL,
}) => {
  await page.goto("/");
  const script = await page.locator('script[type="module"][src^="/assets/"]').getAttribute("src");
  const lab = new URL(baseURL ?? "");

  expect(script).not.toBeNull();
  const files = ["/", script ?? ""];

  const statuses = await Promise.all(
    files.flatMap((path) => [
      statusWithHost(lab.origin, path, lab.host),
      statusWithHost(lab.origin, path, `page.example:${lab.port}`),
    ]),
  );

  expect(statuses).toEqual([200, 403, 200, 403]);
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

test("Lab lets Provider-led · Cascade be inspected without its keys: its three parts' settings from Runtime's catalog, the key each part lacks, and Start disabled", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  await page.locator(`[data-lab-setting-option="${cascade.id}"]`).click();
  await expect(page.locator('[data-lab-run-setting="conversationSelection"]')).toContainText(
    cascade.name,
  );

  // Cascade's panel, from its parts' providers in the catalog: the values each recommends.
  await expect(page.locator('[data-lab-run-setting="cascadeSpeechInputModel"]')).toHaveText(
    "stt-rt-v6",
  );
  await expect(page.locator("#cascade-endpoint-sensitivity")).toHaveValue("-0.3");
  await expect(page.locator("#cascade-max-endpoint-delay")).toHaveValue("3000");
  const reasoningEffort = page.locator('[data-lab-run-setting="cascadeReasoningEffort"]');
  await expect(reasoningEffort).toHaveText("none");
  await reasoningEffort.click();
  await expect(page.locator("[data-lab-setting-option]")).toHaveText([
    "none",
    "low",
    "medium",
    "high",
  ]);
  await page.keyboard.press("Escape");

  // Soniox's voices: the recommended one first and chosen, then the others by initial.
  const voice = page.locator('[data-lab-run-setting="cascadeVoice"]');
  await expect(voice).toHaveText("Adrian");
  await voice.click();
  await expect(page.getByRole("listbox").getByRole("group").first()).toHaveAccessibleName(
    "Recommended",
  );
  await expect(page.locator("[data-lab-setting-option]").first()).toHaveText("Adrian");
  await page.locator('[data-lab-setting-option="Manon"]').click();
  await expect(voice).toHaveText("Manon");

  // The languages both Soniox parts support.
  await page.locator('[data-lab-run-setting="language"]').click();
  await expect(page.locator("[data-lab-setting-option]")).toHaveText(["English", "French"]);
  await page.keyboard.press("Escape");

  // The key each part's chosen provider lacks, and Start alone disabled.
  const missingParts = page.getByTestId("lab-missing-keys").getByRole("listitem");
  await expect(missingParts).toHaveText([
    "speechInput: SONIOX_API_KEY",
    "languageModel: CEREBRAS_API_KEY",
    "speechOutput: SONIOX_API_KEY",
  ]);
  await expect(page.getByTestId("lab-start-interview")).toBeDisabled();
});

test("Lab switches each of Provider-led · Cascade's parts to its second provider without its keys: Gradium's turn rule, OpenAI's reasoning efforts, Gradium's voices in the Run's language and the key each chosen provider lacks", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator('[data-lab-run-setting="conversationSelection"]').click();
  await page.locator(`[data-lab-setting-option="${cascade.id}"]`).click();

  /** Chooses one of a setting's options, as the operator clicks the setting, then the option. */
  const choose = async (setting: string, value: string) => {
    await page.locator(`[data-lab-run-setting="${setting}"]`).click();
    await page.locator(`[data-lab-setting-option="${value}"]`).click();
  };
  const missingParts = page.getByTestId("lab-missing-keys").getByRole("listitem");

  // Gradium's speech-to-text: its delay and Cascade's turn rule, at the values it recommends.
  await choose("cascadeSpeechInputProvider", "gradium");
  await expect(page.locator('[data-lab-run-setting="cascadeSpeechInputProvider"]')).toHaveText(
    "Gradium",
  );
  await expect(page.locator("#cascade-endpoint-sensitivity")).toHaveCount(0);
  await expect(page.locator('[data-lab-run-setting="gradiumDelayInFrames"]')).toHaveText("10");
  await expect(page.locator('[data-lab-run-setting="gradiumTurnHorizon"]')).toHaveText("2");
  await expect(page.locator("#cascade-turn-threshold")).toHaveValue("0.5");
  await expect(page.locator('[data-lab-run-setting="gradiumTurnSteps"]')).toHaveText("3");
  await expect(missingParts).toHaveText([
    "speechInput: GRADIUM_API_KEY",
    "languageModel: CEREBRAS_API_KEY",
    "speechOutput: SONIOX_API_KEY",
  ]);

  // OpenAI Responses: every reasoning effort its model takes.
  await choose("cascadeLanguageModelProvider", "openai");
  const reasoningEffort = page.locator('[data-lab-run-setting="cascadeReasoningEffort"]');
  await expect(reasoningEffort).toHaveText("none");
  await reasoningEffort.click();
  await expect(page.locator("[data-lab-setting-option]")).toHaveText([
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  await page.keyboard.press("Escape");

  // Gradium's voices, each of which speaks one language: Everly in English, Manon in French.
  await choose("cascadeSpeechOutputProvider", "gradium");
  const voice = page.locator('[data-lab-run-setting="cascadeVoice"]');
  await expect(voice).toHaveText("Everly");
  await voice.click();
  await expect(page.locator("[data-lab-setting-option]")).toHaveText(["Everly"]);
  await page.keyboard.press("Escape");
  await choose("language", "fr");
  await expect(voice).toHaveText("Manon");
  await voice.click();
  await expect(page.locator("[data-lab-setting-option]")).toHaveText(["Manon"]);
  await page.keyboard.press("Escape");

  // The languages both Gradium parts support, and the key each chosen provider lacks.
  await page.locator('[data-lab-run-setting="language"]').click();
  await expect(page.locator("[data-lab-setting-option]")).toHaveText(["English", "French"]);
  await page.keyboard.press("Escape");
  await expect(missingParts).toHaveText([
    "speechInput: GRADIUM_API_KEY",
    "languageModel: OPENAI_API_KEY",
    "speechOutput: GRADIUM_API_KEY",
  ]);
  await expect(page.getByTestId("lab-start-interview")).toBeDisabled();
});

test("Lab sets up Ordered steps · Cascade without its keys: its ordered-step editor and starter, a fourth Cascade picker for its decision model and no saved prompt, while Provider-led · Cascade keeps three pickers and its blank farewell", async ({
  page,
}) => {
  await page.goto("/");
  const selection = page.locator('[data-lab-run-setting="conversationSelection"]');
  const pickers = page.locator(
    '[data-lab-run-setting^="cascade"][data-lab-run-setting$="Provider"]',
  );
  const farewell = page.getByLabel("Farewell (optional)");
  const missingParts = page.getByTestId("lab-missing-keys").getByRole("listitem");
  /** Selects a combination, as the operator clicks the list, then the combination. */
  const select = async ({ id, name }: Readonly<{ id: string; name: string }>) => {
    await selection.click();
    await page.locator(`[data-lab-setting-option="${id}"]`).click();
    await expect(selection).toContainText(name);
  };

  await select(orderedSteps);

  // Cascade's four parts, the decision model on its first provider, and the key each lacks.
  await expect(pickers).toHaveCount(4);
  const decisionModel = page.locator('[data-lab-run-setting="cascadeDecisionModelProvider"]');
  await expect(decisionModel).toHaveText("Cerebras");
  await expect(missingParts).toHaveText([
    "speechInput: SONIOX_API_KEY",
    "languageModel: CEREBRAS_API_KEY",
    "decisionModel: CEREBRAS_API_KEY",
    "speechOutput: SONIOX_API_KEY",
  ]);

  // The ordered-step editor with its starter: shared instructions, four steps and the farewell,
  // and none of the saved prompts' controls.
  await expect(page.locator("#ordered-steps-instructions")).toHaveValue(/^## Role/u);
  const stepIds = page.getByLabel("ID", { exact: true });
  await expect(stepIds).toHaveCount(4);
  for (const [place, id] of ["opening", "recent_use", "friction", "value"].entries())
    await expect(stepIds.nth(place)).toHaveValue(id);
  await expect(farewell).toHaveValue(
    "That's everything I wanted to ask. Thank you for your time, and goodbye.",
  );
  await expect(page.locator('[data-lab-run-setting="promptId"]')).toHaveCount(0);
  await expect(page.locator("#live-prompt-editor")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save As" })).toHaveCount(0);
  await expect(page.getByTestId("ordered-steps-problem")).toHaveCount(0);
  await expect(page.getByTestId("lab-start-interview")).toBeDisabled();

  // Provider-led · Cascade: three pickers, its saved prompts and no farewell of ordered steps'.
  await select(cascade);
  await expect(pickers).toHaveCount(3);
  await expect(decisionModel).toHaveCount(0);
  await expect(farewell).toHaveValue("");
  await expect(page.locator('[data-lab-run-setting="promptId"]')).toBeVisible();
  await expect(page.locator(".ordered-step")).toHaveCount(0);

  // Back on ordered steps, its own fields are as it left them.
  await select(orderedSteps);
  await expect(pickers).toHaveCount(4);
  await expect(farewell).toHaveValue(
    "That's everything I wanted to ask. Thank you for your time, and goodbye.",
  );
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

  // The agent's audio as the page receives it: each binary frame of the Run's media socket, when
  // it arrived and its size.
  const frames: Readonly<{ at: number; bytes: number }>[] = [];
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/media")) return;
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") frames.push({ at: Date.now(), bytes: payload.byteLength });
    });
  });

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

  // Runtime paces the opening to the page, though the stand-in sends its 1.2 s at once: 60 frames
  // of 20 ms (960 bytes at 24 kHz) that reach the page spread over time, not in one burst. The
  // page clocks each frame when it handles it, and a busy page on a shared runner can handle the
  // first frames late, so this checks only that pacing is there: unpaced, the 60 frames would
  // land within a few ms. The exact rhythm, a cushion then a frame every 20 ms, is checked on a
  // fake clock in worker/media/mediaSession.test.ts.
  await expect.poll(() => frames.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(60);
  const opening = frames.slice(0, 60);
  expect(opening.every(({ bytes }) => bytes === 960)).toBe(true);
  expect((opening.at(-1)?.at ?? 0) - (opening[0]?.at ?? 0)).toBeGreaterThanOrEqual(500);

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

test("Lab's direct runner holds a whole Gemini Live call over ws-media-v1 from a raw JSON Start on its stand-in: the opening plays paced, the live Conversation state shows, End silences the page at once, and Lab records the Run's terminal result", async ({
  page,
  baseURL,
}) => {
  // A Start with its input pre-built, as an automated voice test sends any Conversation's.
  const start: DirectRunStart = {
    selection: {
      conversation: { id: "provider-led", version: 1 },
      execution: { id: "gemini-live", version: 1 },
    },
    agentInput: {
      contract: "provider-led-input/v1",
      instructions: "Greet the participant, then ask how their day went.",
      finishToolDescription: "End the interview once the participant has answered.",
      durationMs: 60_000,
      maximumClosingDurationMs: 45_000,
    },
    executionSettings: {
      model: "gemini-4-live",
      voice: "Kore",
      endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
      silenceDurationMs: 2_000,
    },
    interruption: "not_allowed",
    language: "en",
    maxDurationMs: 60_000,
    maximumClosingDurationMs: 45_000,
  };

  // The agent's audio as the page receives it: each binary frame of the Run's media socket.
  const frames: Readonly<{ at: number; bytes: number }>[] = [];
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/media")) return;
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") frames.push({ at: Date.now(), bytes: payload.byteLength });
    });
  });

  await prepareDirectRun(page, baseURL ?? "", start);
  const surface = page.getByTestId("lab-interview");
  await expect(surface).toHaveAttribute("data-runtime-phase", "setup");

  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/_api/runtime/runs",
  );
  await page.getByTestId("lab-start-interview").click();
  const answered = await started;
  expect(answered.status()).toBe(200);
  // The Start carries the input as it was built, every setting and the language, and no saved
  // prompt's provenance.
  const sent: unknown = answered.request().postDataJSON();
  expect(sent).toMatchObject({
    profile: "ws-media-v1",
    selection: start.selection,
    agentInput: start.agentInput,
    executionSettings: start.executionSettings,
    interruption: "not_allowed",
    language: "en",
  });
  expect(sent).not.toHaveProperty("promptProvenance");
  const runId = (await answered.headerValue("X-Lab-Run-Id")) ?? "";
  await expect(surface).toHaveAttribute("data-runtime-phase", "live", { timeout: 30_000 });
  await expect(surface).toHaveAttribute("data-live-run-id", runId);

  // Runtime's live Conversation state, as Lab's page shows it.
  await expect(page.getByTestId("conversation-state")).toHaveText("conversation");

  // The opening plays in the page, paced at real time: 60 frames of 20 ms spread over time,
  // though the stand-in sends its 1.2 s at once (as in the call through Lab's form above).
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
  await expect.poll(() => frames.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(60);
  const opening = frames.slice(0, 60);
  expect(opening.every(({ bytes }) => bytes === 960)).toBe(true);
  expect((opening.at(-1)?.at ?? 0) - (opening[0]?.at ?? 0)).toBeGreaterThanOrEqual(500);

  // End: the participant's Stop silences the page at once, and the Run ends.
  await page.getByTestId("lab-finish-interview").click();
  await expect(playback).toHaveCount(0);
  await expect(surface).toHaveAttribute("data-runtime-phase", "ended", { timeout: 30_000 });

  // Lab stores Runtime's terminal result: the Run completed on the participant's Stop.
  const stored = await page.request.get(`/_api/runs/${encodeURIComponent(runId)}`);
  expect(stored.status()).toBe(200);
  expect(await stored.json()).toMatchObject({
    runId,
    executionModel: "gemini-4-live",
    terminalResult: { runId, outcome: "completed", reason: "participant_stopped" },
  });

  // The helper had the page record its timeline, which the voice suite's checks read: the Run
  // live with its Conversation state, then ended.
  const shown = (await readTimeline(page)).map(({ phase, conversation }) => ({
    phase,
    conversation,
  }));
  expect(shown).toContainEqual({ phase: "live", conversation: "conversation" });
  expect(shown).toContainEqual({ phase: "ended", conversation: null });
});
