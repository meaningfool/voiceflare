// How the suite drives Lab's page and reads what Lab and Runtime recorded of a Run. The page runs
// in the browser audio testkit's Chromium, whose microphone plays the suite's recorded answers
// (./audio) and whose meters report what the page sent and played.
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type {
  RecordingFinished,
  VoiceBrowserSession,
  VoiceBrowserState,
} from "@meaningfool/browser-audio-testkit";
import type { Page } from "@playwright/test";
import { Schema } from "effect";
import { decisionSchema } from "../../worker/runtime-core/designs/api/decision.ts";
import type { DiagnosticRow } from "../../worker/runtime-core/host/diagnosticPage.ts";
import { diagnosticPageSchema } from "../../worker/runtime-core/host/diagnosticPage.testing.ts";
import {
  conversationCatalogSchema,
  type ConversationSelection,
} from "../../worker/shared/contracts/conversationSelection.ts";
import { gateTestOptionsDiagnostics } from "../../worker/shared/contracts/gateTestOptions.ts";
import { LabRunDetail } from "../../worker/shared/contracts/labApi.ts";
import type { ConnectionPayload } from "../../worker/shared/contracts/runtimeConnection.ts";
import type {
  Check,
  Clip,
  Decision,
  ProviderEvent,
  RuntimeCommand,
  RuntimeUsage,
  Settlement,
  Turn,
} from "./checks.ts";
import {
  executions,
  orderedStepsCascade,
  selectCascadeProviders,
  selectDecisionThreshold,
  type Execution,
  type ExecutionId,
} from "./scenarios.ts";

/** Lab's origin, which serves the page, and Runtime's, as the runner (./run.ts) gives them. */
export function origins(): Readonly<{ lab: string; runtime: string }> {
  const lab = process.env.TEST_LAB_ORIGIN;
  const runtime = process.env.TEST_RUNTIME_ORIGIN;

  if (!lab || !runtime)
    throw new Error("Run pnpm test:voice, whose runner starts Lab and Runtime.");

  return { lab, runtime };
}

// Each clip names how it was made: its provenance, its voice, and the model or the rate that
// spoke it.
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      clips: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          text: Schema.String,
          provenance: Schema.NonEmptyString,
          voice: Schema.NonEmptyString,
          model: Schema.optionalKey(Schema.NonEmptyString),
          wordsPerMinute: Schema.optionalKey(Schema.Finite),
          durationSeconds: Schema.Finite,
          segments: Schema.Array(
            Schema.Struct({
              text: Schema.String,
              startSeconds: Schema.Finite,
              endSeconds: Schema.Finite,
            }),
          ),
        }),
      ),
    }),
  ),
);

/**
 * A recorded answer of ./audio, with the path of its WAV: a normal answer, a long one, or the
 * participant asking to stop the interview early (`early-stop`).
 */
export async function loadClip(
  id: "normal-answer" | "long-answer" | "early-stop",
): Promise<Clip & Readonly<{ path: string; provenance: string; voice: string }>> {
  const manifest = decodeManifest(
    await readFile(new URL("./audio/manifest.json", import.meta.url), "utf8"),
  );
  const clip = manifest.clips.find((candidate) => candidate.id === id);

  if (clip === undefined) throw new Error(`No clip ${id} in tests/voice/audio/manifest.json`);

  return { ...clip, path: fileURLToPath(new URL(`./audio/${id}.wav`, import.meta.url)) };
}

/** How a test sets up Lab's page before Start. Anything not named keeps Lab's default. */
export type RunPlan = Readonly<{
  /** The execution's combination in Runtime's catalog (./scenarios.ts). */
  conversation: Execution["conversation"];
  /** The agent's instructions (./prompts.ts), in place of Lab's saved prompt. */
  instructions: string;
  /** The `finish` tool's description, in place of Lab's default. */
  finishToolDescription?: string;
  /** The closing's farewell; without one, the closing speaks none. */
  farewell?: string;
  interruption?: "allowed" | "not_allowed";
  /** One of Lab's time limits, such as a minute. */
  maxDurationMs?: number;
  /** No cap on a reply's output, so that a long passage is read in full. */
  unlimitedOutput?: boolean;
  /** The closing's maximum duration, so that a long reply in flight can finish. */
  maximumClosingSeconds?: number;
}>;

async function choose(page: Page, setting: string, value: string): Promise<void> {
  await page.locator(`[data-lab-run-setting="${setting}"]`).click();
  await page.locator(`[data-lab-setting-option="${value}"]`).click();
}

/**
 * Records, in the page, each change of the Run's phase and Conversation state that Lab shows, with
 * its time: `data-runtime-phase` and the closing's `data-farewell`.
 */
const timelineScript = `(() => {
  const timeline = [];
  let last = "";
  globalThis.__voiceTimeline = timeline;
  const sample = () => {
    const surface = document.querySelector('[data-testid="lab-interview"]');
    const conversation = document.querySelector('[data-testid="conversation-state"]');
    const entry = {
      phase: surface?.getAttribute("data-runtime-phase") ?? null,
      conversation: conversation?.textContent ?? null,
      farewell: conversation?.getAttribute("data-farewell") ?? null,
    };
    const key = JSON.stringify(entry);
    if (key === last) return;
    last = key;
    timeline.push({ atUnixMs: Date.now(), ...entry });
  };
  new MutationObserver(sample).observe(document, {
    subtree: true, childList: true, attributes: true, characterData: true,
  });
})();`;

/**
 * Leaked speech, which `not_allowed` assumes can happen: the page's switch-off of its microphone
 * never reaches the track, so the participant's speech still reaches the call while the
 * agent speaks. Its stop still ends the track. Added after the testkit's microphone, which
 * it wraps.
 */
const leakScript = `(() => {
  const devices = navigator.mediaDevices;
  if (!devices) return;
  const getUserMedia = devices.getUserMedia.bind(devices);
  devices.getUserMedia = async (constraints) => {
    const stream = await getUserMedia(constraints);
    for (const track of stream.getAudioTracks()) {
      const enabled =
        Object.getOwnPropertyDescriptor(track, "enabled") ??
        Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, "enabled");
      Object.defineProperty(track, "enabled", {
        configurable: true,
        get: () => enabled.get.call(track),
        set: (value) => {
          if (value) enabled.set.call(track, value);
        },
      });
    }
    return stream;
  };
})();`;

/**
 * Opens Lab's page and sets it up for `plan`; with `leak`, the page's microphone leaks. Answers
 * the farewell the page holds, `null` when it is blank: the closing then speaks none.
 */
export async function prepareRun(
  session: VoiceBrowserSession,
  plan: RunPlan,
  options: Readonly<{ leak?: boolean }> = {},
): Promise<string | null> {
  const { page } = session;
  await session.context.addInitScript({ content: timelineScript });

  if (options.leak === true) await session.context.addInitScript({ content: leakScript });
  await page.goto(origins().lab);
  await choose(page, "conversationSelection", plan.conversation);
  // The recorded answers are English: the Start names its language, as every Start does, and its
  // execution settings are those the execution's panel starts from, Runtime's recommended ones.
  await choose(page, "language", "en");

  // Cascade runs on the providers the run chose (./run.ts), each at the settings it recommends,
  // its model at the reasoning effort `CASCADE_REASONING_EFFORT` names, if any.
  if (plan.conversation === executions.cascade.conversation) {
    const providers = selectCascadeProviders(process.env);
    await choose(page, "cascadeSpeechInputProvider", providers.speechInput);
    await choose(page, "cascadeLanguageModelProvider", providers.languageModel);
    await choose(page, "cascadeSpeechOutputProvider", providers.speechOutput);
    const reasoningEffort = process.env.CASCADE_REASONING_EFFORT;

    if (reasoningEffort !== undefined && reasoningEffort !== "")
      await choose(page, "cascadeReasoningEffort", reasoningEffort);
  }

  if (plan.interruption !== undefined) await choose(page, "interruption", plan.interruption);

  if (plan.maxDurationMs !== undefined)
    await choose(page, "maxDurationMs", String(plan.maxDurationMs));

  if (plan.unlimitedOutput === true) await choose(page, "outputCapMode", "inf");

  if (plan.maximumClosingSeconds !== undefined)
    await page.locator("#maximum-closing-duration").fill(String(plan.maximumClosingSeconds));
  await page.locator("#live-prompt-editor").fill(plan.instructions);

  if (plan.finishToolDescription !== undefined)
    await page.locator("#live-finish-description").fill(plan.finishToolDescription);
  const farewell = page.locator("#live-farewell");
  await farewell.fill(plan.farewell ?? "");
  const held = await farewell.inputValue();

  return held.trim() === "" ? null : held;
}

/**
 * A Start of Lab's direct runner (src/apps/lab/directRunner.ts), which it reads as JSON: the
 * combination, the input pre-built in any format the combination accepts, which Runtime checks,
 * every execution setting, the interruption, the language, and the limits the page waits for. It
 * names no saved prompt.
 */
export type DirectRunStart = Readonly<{
  selection: ConversationSelection;
  agentInput: ConnectionPayload;
  executionSettings: Readonly<Record<string, Schema.Json>>;
  interruption: "allowed" | "not_allowed";
  language: string;
  maxDurationMs: number;
  maximumClosingDurationMs?: number;
}>;

/**
 * Opens Lab's direct runner on Lab's own origin, `labOrigin`, at `/?mode=direct`, and types
 * `start` as its Start JSON: any Conversation over `ws-media-v1`, with no form editor. The runner
 * shows the Run as Lab's page does, so `startRun`, `clickEnd` and `waitForEnded` read it alike,
 * and the page records its timeline, as `prepareRun`'s does, for `readTimeline`. It takes Lab's
 * origin rather than reading `origins()`, which needs Runtime's origin too, so that the Lab smoke
 * test, whose runner gives Lab's origin alone, drives it too.
 */
export async function prepareDirectRun(
  page: Page,
  labOrigin: string,
  start: DirectRunStart,
): Promise<void> {
  await page.addInitScript({ content: timelineScript });
  await page.goto(new URL("/?mode=direct", labOrigin).toString());
  await page.getByLabel("Start JSON").fill(JSON.stringify(start));
}

const decodeCatalog = Schema.decodeUnknownSync(conversationCatalogSchema);

/**
 * Ordered steps' Start on Cascade, through Lab's direct runner: `input`, an
 * `ordered-steps-input/v1` input, in English, with each of Cascade's four parts on the provider the
 * run chose (`selectCascadeProviders`), at the settings Lab's catalog says it recommends, the model
 * at the reasoning effort `CASCADE_REASONING_EFFORT` names, if any, and TypeSafe's Jev, when it
 * decides, at the threshold `CASCADE_DECISION_THRESHOLD` names, if any
 * (`selectDecisionThreshold`).
 */
export async function orderedStepsStart(
  input: ConnectionPayload,
  limits: Readonly<{
    interruption: "allowed" | "not_allowed";
    maxDurationMs: number;
    maximumClosingDurationMs?: number;
  }>,
): Promise<DirectRunStart> {
  const catalog = decodeCatalog(await getJson(`${origins().lab}/_api/conversation-selections`));
  const entry = catalog.selections.find(({ id }) => id === orderedStepsCascade.id);

  if (entry === undefined) throw new Error(`Lab's catalog lists no ${orderedStepsCascade.id}`);
  const chosen = selectCascadeProviders(process.env);
  const reasoningEffort = process.env.CASCADE_REASONING_EFFORT;
  const threshold = selectDecisionThreshold(process.env, chosen);

  const executionSettings = Object.fromEntries(
    entry.parts.map(({ part, providers }) => {
      const provider = Object.entries(chosen).find(([name]) => name === part)?.[1];
      const declared = providers.find((candidate) => candidate.provider === provider);

      if (declared === undefined)
        throw new Error(`${orderedStepsCascade.id} offers no ${String(provider)} for ${part}`);

      return [
        part,
        part === "languageModel" && reasoningEffort !== undefined && reasoningEffort !== ""
          ? { ...declared.recommended, reasoningEffort }
          : part === "decisionModel" && threshold !== null
            ? { ...declared.recommended, threshold }
            : declared.recommended,
      ];
    }),
  );

  return {
    selection: orderedStepsCascade.selection,
    agentInput: input,
    executionSettings,
    language: "en",
    ...limits,
  };
}

/**
 * Waits until Lab shows the Run in `phase`, or failed, within `timeoutMs`; answers whether it
 * failed.
 */
async function reachPhase(page: Page, phase: "live" | "ended", timeoutMs: number) {
  await page
    .locator(
      `[data-testid="lab-interview"]:is([data-runtime-phase="${phase}"], [data-runtime-phase="failed"])`,
    )
    .waitFor({ timeout: timeoutMs });

  return (await page.getByTestId("lab-interview").getAttribute("data-runtime-phase")) === "failed";
}

/**
 * Waits until Lab shows the Run in `phase`, within `timeoutMs`; fails at once if Lab shows it
 * failed.
 */
async function waitForPhase(page: Page, phase: "live" | "ended", timeoutMs: number) {
  if (await reachPhase(page, phase, timeoutMs))
    throw new Error(
      `Lab shows the Run failed: ${await page.getByRole("status").first().innerText()}`,
    );
}

/** Starts the Run and waits until Lab shows it live; answers its id. */
export async function startRun(page: Page): Promise<string> {
  await page.getByTestId("lab-start-interview").click();
  await waitForPhase(page, "live", 60_000);
  const runId = await page.getByTestId("lab-interview").getAttribute("data-live-run-id");

  if (runId === null) throw new Error("Lab shows the Run live without its id");

  return runId;
}

/** Waits until Lab shows the Run ended, within `timeoutMs`. */
export function waitForEnded(page: Page, timeoutMs: number): Promise<void> {
  return waitForPhase(page, "ended", timeoutMs);
}

/**
 * Waits until Lab shows the Run over, ended or failed, within `timeoutMs`, for a scenario that
 * judges a failed Run by its record too, which says why it failed.
 */
export async function waitForOver(page: Page, timeoutMs: number): Promise<void> {
  await reachPhase(page, "ended", timeoutMs);
}

/** Clicks End, the participant's Stop: when the click started and when it returned. */
export async function clickEnd(
  page: Page,
): Promise<Readonly<{ startedAt: number; doneAt: number }>> {
  const button = page.getByTestId("lab-finish-interview");
  await button.waitFor();
  const startedAt = Date.now();
  await button.click();

  return { startedAt, doneAt: Date.now() };
}

/** Polls `read` every 200 ms until it answers a value, for at most `timeoutMs`. */
export async function waitFor<Value>(
  what: string,
  timeoutMs: number,
  read: () => Promise<Value | undefined>,
): Promise<Value> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const value = await read();

    if (value !== undefined) return value;

    if (Date.now() > deadline)
      throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}`);
    await delay(200);
  }
}

/** Whether the agent has spoken and then been silent for `quietMs`. */
export function agentQuiet(state: VoiceBrowserState, quietMs: number, now: number): boolean {
  const last = state.incoming.transitions.at(-1);

  return (
    state.incoming.firstNonzeroAtUnixMs !== null &&
    !state.incoming.active &&
    last !== undefined &&
    now - last.atUnixMs >= quietMs
  );
}

/** Whether the page's microphone is on: enabled and live. */
const microphoneOn = (state: VoiceBrowserState) =>
  state.track !== null && state.track.enabled && state.track.readyState === "live";

/**
 * Waits until the agent has finished speaking and the microphone is on for an answer: true then.
 * With `over`, false as soon as it says no answer turn will come, such as a Run that began its
 * closing, whose page switches the microphone off for good.
 */
export async function waitForAnswerTurn(
  session: VoiceBrowserSession,
  over?: () => Promise<boolean>,
): Promise<boolean> {
  return waitFor("the agent to finish and the microphone to open", 60_000, async () => {
    if (over !== undefined && (await over())) return false;
    const state = await session.readState();

    return agentQuiet(state, 800, Date.now()) && microphoneOn(state) ? true : undefined;
  });
}

/** Waits until the agent has been speaking for `forMs`. */
export async function waitForAgentSpeaking(
  session: VoiceBrowserSession,
  forMs: number,
): Promise<void> {
  await waitFor("the agent to speak", 60_000, async () => {
    const state = await session.readState();
    const first = state.incoming.firstNonzeroAtUnixMs;

    return state.incoming.active && first !== null && Date.now() - first >= forMs
      ? true
      : undefined;
  });
}

const TimelineEntry = Schema.Struct({
  atUnixMs: Schema.Finite,
  phase: Schema.NullOr(Schema.String),
  conversation: Schema.NullOr(Schema.String),
  farewell: Schema.NullOr(Schema.String),
});

export type TimelineEntry = typeof TimelineEntry.Type;

const decodeTimeline = Schema.decodeUnknownSync(Schema.Array(TimelineEntry));

/** The phases and Conversation states the page showed, in order, with their times. */
export async function readTimeline(page: Page): Promise<readonly TimelineEntry[]> {
  return decodeTimeline(await page.evaluate("globalThis.__voiceTimeline ?? []"));
}

/**
 * Whether the page showed that no answer turn will come: the Run's closing, which switches the
 * microphone off for good, its end, or its failure.
 */
export function answerTurnsOver(timeline: readonly TimelineEntry[]): boolean {
  return timeline.some(
    (entry) => entry.farewell !== null || entry.phase === "ended" || entry.phase === "failed",
  );
}

/** When the page first showed the Run live, and its closing. */
export function timelineMoments(timeline: readonly TimelineEntry[]) {
  return {
    liveAt: timeline.find((entry) => entry.phase === "live")?.atUnixMs ?? null,
    closingAt: timeline.find((entry) => entry.farewell !== null)?.atUnixMs ?? null,
    announced: [
      ...new Set(timeline.flatMap((entry) => (entry.farewell === null ? [] : [entry.farewell]))),
    ],
  };
}

const decodeLabRun = Schema.decodeUnknownSync(LabRunDetail);

const decodeControllerState = Schema.decodeUnknownSync(
  Schema.Struct({
    completion: Schema.optional(
      Schema.Struct({
        outcome: Schema.String,
        endReason: Schema.String,
        warnings: Schema.Array(Schema.String),
      }),
    ),
  }),
);

const decodeDiagnosticPage = Schema.decodeUnknownSync(diagnosticPageSchema);

const decodeGateOptions = Schema.decodeUnknownSync(
  Schema.fromJsonString(gateTestOptionsDiagnostics["gate.test_options"]),
);

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url);

  if (!response.ok) throw new Error(`GET ${new URL(url).pathname} answered ${response.status}`);

  return response.json();
}

/** Lab's record of an ended Run, once Lab holds Runtime's terminal result for it. */
async function readLabRun(lab: string, runId: string) {
  return waitFor("Lab to store the Run's result", 30_000, async () => {
    const detail = decodeLabRun(await getJson(`${lab}/_api/runs/${encodeURIComponent(runId)}`));

    return detail.terminalResult === undefined ? undefined : detail;
  });
}

/** Runtime's completion of a Run, once it has one. */
async function readCompletion(runtime: string, runId: string) {
  return waitFor(
    "Runtime to complete the Run",
    30_000,
    async () =>
      decodeControllerState(
        await getJson(`${runtime}/_runtime/controllers/${encodeURIComponent(runId)}`),
      ).completion,
  );
}

/** Every row of a Run's diagnostic log, as Runtime's local route pages it. */
async function readDiagnostics(runtime: string, runId: string): Promise<DiagnosticRow[]> {
  const rows: DiagnosticRow[] = [];
  let cursor = 0;

  for (;;) {
    const page = decodeDiagnosticPage(
      await getJson(
        `${runtime}/_runtime/controllers/${encodeURIComponent(runId)}/diagnostics?cursor=${cursor}`,
      ),
    );
    rows.push(...page.records);
    cursor = page.cursor;

    if (!page.hasMore) return rows;
  }
}

const decodeDecision = Schema.decodeUnknownSync(Schema.fromJsonString(decisionSchema), {
  onExcessProperty: "error",
});

/**
 * The turn decisions the Run logged, in order (`conversation.decision`), each read strictly
 * against its closed record: a field outside it fails the read.
 */
export function decisionsOf(rows: readonly DiagnosticRow[]): readonly Decision[] {
  return rows.flatMap((row) =>
    row.kind === "conversation.decision" ? [decodeDecision(row.payload)] : [],
  );
}

/** How many tool calls the Run handled, from its diagnostic log. */
export function toolCallsOf(rows: readonly DiagnosticRow[]): number {
  return rows.filter((row) => row.kind === "runtime.tool_call_handled").length;
}

/** Runtime's usage account of the Run, from the result Lab stored; null when it carries none. */
export function runtimeUsageOf(detail: typeof LabRunDetail.Type): RuntimeUsage {
  const result = detail.terminalResult;

  return result !== undefined && "runtimeUsage" in result ? result.runtimeUsage : null;
}

/** The voice Gate's test options the Run applied, from its diagnostic log; null when none. */
export function gateOptionsOf(rows: readonly DiagnosticRow[]) {
  const row = rows.find((candidate) => candidate.kind === "gate.test_options");

  return row === undefined ? null : decodeGateOptions(row.payload);
}

const decodeProviderEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      providerEventType: Schema.String,
      responseId: Schema.optional(Schema.String),
      itemId: Schema.optional(Schema.String),
    }),
  ),
);

/** The OpenAI server events the Run's diagnostic log records Runtime observing, in order. */
export function providerEventsOf(rows: readonly DiagnosticRow[]): ProviderEvent[] {
  return rows
    .filter((row) => row.kind === "realtime.provider_event_observed")
    .map((row) => {
      const payload = decodeProviderEvent(row.payload);

      return {
        type: payload.providerEventType,
        atUnixMs: row.at,
        ...(payload.responseId === undefined ? {} : { responseId: payload.responseId }),
        ...(payload.itemId === undefined ? {} : { itemId: payload.itemId }),
      };
    });
}

const decodeLiveFailure = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ errorText: Schema.String, code: Schema.optional(Schema.String) }),
  ),
);

/**
 * The failures Runtime heard while the Run was live, in order (`runtime.live_degraded`), each its
 * error text, with the provider's code when it names another.
 */
export function liveFailuresOf(rows: readonly DiagnosticRow[]): readonly string[] {
  return rows
    .filter((row) => row.kind === "runtime.live_degraded")
    .map((row) => {
      const { errorText, code } = decodeLiveFailure(row.payload);

      return code === undefined || code === errorText ? errorText : `${errorText} (${code})`;
    });
}

const decodeRunPassCommands = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      commands: Schema.Array(
        Schema.Struct({
          command: Schema.String,
          id: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
);

/** The driver commands the Run's diagnostic log records Runtime issuing in each pass, in order. */
export function runtimeCommandsOf(rows: readonly DiagnosticRow[]): RuntimeCommand[] {
  return rows
    .filter((row) => row.kind === "run.pass")
    .flatMap((row) =>
      decodeRunPassCommands(row.payload).commands.map((command) => ({
        command: command.command,
        id: command.id,
        atUnixMs: row.at,
      })),
    );
}

/** How an ended Run settled, as Lab and Runtime recorded it, and its diagnostic log. */
export async function readSettlement(runId: string) {
  const { lab, runtime } = origins();
  const detail = await readLabRun(lab, runId);
  const completion = await readCompletion(runtime, runId);
  const diagnostics = await readDiagnostics(runtime, runId);
  const result = detail.terminalResult;

  const turns: Turn[] = detail.transcript.turns.map((turn) => ({
    role: turn.role === "participant" ? "participant" : "agent",
    text: turn.text,
    step: "step" in turn ? turn.step : null,
    cut: "cut" in turn ? turn.cut : false,
    ignored: "ignored" in turn ? turn.ignored : false,
    ...("replyId" in turn ? { replyId: turn.replyId } : {}),
  }));

  const settled: Settlement = {
    labOutcome: detail.outcome ?? null,
    labEndReason: detail.endReason ?? null,
    result:
      result === undefined
        ? null
        : result.outcome === "failed_to_start" || result.outcome === "lost"
          ? {
              outcome: result.outcome,
              reason: null,
              transcriptCompleteness: null,
              incompleteReasons: [],
              liveAt: null,
              endedAt: result.endedAt,
            }
          : {
              outcome: result.outcome,
              reason: result.reason ?? null,
              transcriptCompleteness: result.transcriptCompleteness,
              incompleteReasons: result.transcriptIncompleteReasons.map((reason) => reason.kind),
              liveAt: result.liveAt,
              endedAt: result.endedAt,
            },
    warnings: completion.warnings,
    liveFailures: liveFailuresOf(diagnostics),
    turns,
  };

  return { settled, detail, completion, diagnostics };
}

/** What a test keeps of its Run, filled as it goes, so that a failure still leaves what it saw. */
export type Evidence = {
  execution: ExecutionId;
  scenario: string;
  /**
   * What the page reported going wrong, in order, each with its source: uncaught exceptions,
   * console errors, responses with an error status and failed requests (../pageErrors.ts).
   */
  pageErrors: readonly string[];
  /** The requests the page cancelled itself, which are no error, such as its closed event stream. */
  cancelledRequests: readonly string[];
  plan?: RunPlan;
  /** The Start a scenario gave Lab's direct runner, in place of a plan for Lab's page. */
  start?: DirectRunStart;
  runId?: string;
  /** The testkit's account of the page's microphone, playback and clips, or why it has none. */
  browser?: VoiceBrowserState | string;
  timeline?: readonly TimelineEntry[] | string;
  lab?: typeof LabRunDetail.Type;
  runtime?: Readonly<{
    completion: Readonly<{ outcome: string; endReason: string; warnings: readonly string[] }>;
    diagnostics: readonly DiagnosticRow[];
  }>;
  checks?: readonly Check[];
  /** The page's recorded audio, capture.webm beside this file, or why there is none. */
  recording?: RecordingFinished | string;
};

/** Writes a test's evidence as JSON. */
export async function writeEvidence(path: string, evidence: Evidence): Promise<void> {
  await writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`);
}
