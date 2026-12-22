// @vitest-environment happy-dom

import { Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readVitestAsymmetricMatcher } from "@/test/asymmetricMatcher";
import { runInAct } from "@/test/domTestSetup";

import { createInterviewPromptProvenance } from "./data/interviewPrompt";
import { addMissingKeys } from "./content/providerKeys";
import {
  defaultFarewellFinishToolDescription,
  defaultFinishToolDescription,
  orderedStepsStarterTexts,
} from "./content/presets";
import type {
  LabInterviewClient,
  LabInterviewConfig,
  LabInterviewStartRequest,
  LabInterviewStatus,
  LabOpaqueAgentInput,
} from "./interviewClient";
import type {
  LabRealtimeClient,
  LabRealtimeClientStartRequest,
} from "./realtimeClient/labRealtimeClient";
import { createWorkerLabRunStore, type LabRunDetail, type LabRunStore } from "./data/labRunStore";
import { RUNTIME_WORKER_UNAVAILABLE_MESSAGE } from "./realtimeClient/realtimeSignaling";
import {
  type InterviewLabDependencies,
  type InterviewLabHandle,
  mountInterviewLab,
} from "./InterviewLab";
import type { LabPromptOption, LabPromptStore } from "./labPrompts";
import type { LabWsMediaClient } from "./wsMediaClient/labWsMediaClient";
import type { ConversationCatalog } from "../../../worker/shared/contracts/conversationSelection.ts";
import {
  cascadeEntry,
  geminiLiveEntry,
  orderedStepsCascadeEntry,
  realtimeEntry,
} from "../../../worker/shared/testing/catalogEntries.ts";

/** Runtime's catalog as it lists Provider-led · Realtime, holding OpenAI's key. */
const labConversationStore = {
  list: async () => ({ selections: [realtimeEntry({ held: true })] }),
};

const runSettingSelectNames = [
  "conversationSelection",
  "maxDurationMs",
  "interruption",
  "language",
  "realtimeModel",
  "reasoningEffort",
  "voice",
  "inputNoiseReduction",
  "semanticVadEagerness",
  "outputCapMode",
  "truncation",
] as const;

function runSettingDisabledByName(root: HTMLElement): Readonly<Record<string, boolean>> {
  return Object.fromEntries(
    runSettingSelectNames.map((name) => [name, settingTrigger(root, name).disabled]),
  );
}

/** The Lab pages a test mounted, which `afterEach` closes. */
const mountedLabs: InterviewLabHandle[] = [];

async function mountLab(dependencies: InterviewLabDependencies): Promise<InterviewLabHandle> {
  let lab: InterviewLabHandle | undefined;
  await runInAct(() => {
    lab = mountInterviewLab({ labConversationStore, ...dependencies });
  });

  if (lab === undefined) throw new Error("The Lab page did not mount.");
  mountedLabs.push(lab);

  return lab;
}

async function unmountLab(lab: InterviewLabHandle): Promise<void> {
  await runInAct(() => lab.unmount());
}

/** A page root in the document, where Radix also renders an open setting's options. */
function createPageRoot(): HTMLElement {
  const root = document.createElement("div");
  document.body.append(root);

  return root;
}

afterEach(async () => {
  for (const lab of mountedLabs.splice(0)) await unmountLab(lab);
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("Interview Lab status projection", () => {
  it("enables Save As for changed text and selects a newly saved prompt", async () => {
    const root = createPageRoot();
    const prompts = createFakeLabPromptStore(createLabPromptOptions());

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: null,
      labPromptStore: prompts,
    });
    await flushPromises();

    const saveAs = buttonNamed(root, "Save As");
    expect(saveAs.disabled).toBe(true);
    await typeInto(
      requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement),
      "Changed text\n",
    );
    expect(saveAs.disabled).toBe(false);
    await runInAct(() => saveAs.click());

    const [, newChoice] = document.querySelectorAll<HTMLInputElement>('input[name="save-choice"]');

    if (newChoice === undefined) throw new Error("Missing the Save as new prompt choice");
    await runInAct(() => newChoice.click());
    await typeInto(
      requiredElement(document.body, "#new-prompt-name", HTMLInputElement),
      "Experiment",
    );
    await runInAct(() => buttonNamed(document.body, "Save").click());
    await flushPromises();
    expect(prompts.created).toEqual([{ name: "Experiment", content: "Changed text\n" }]);
    expect(settingShown(root, "promptId")).toBe("Experiment");
    expect(requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement).value).toBe(
      "Changed text\n",
    );

    await typeInto(
      requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement),
      "Replacement\n",
    );
    await runInAct(() => saveAs.click());
    await runInAct(() =>
      requiredElement(document.body, 'input[name="save-choice"]', HTMLInputElement).click(),
    );
    await runInAct(() => buttonNamed(document.body, "Save").click());
    await flushPromises();
    expect(prompts.updated).toEqual([{ id: "saved-1", content: "Replacement\n" }]);
    expect(settingShown(root, "promptId")).toBe("Experiment");
    expect(saveAs.disabled).toBe(true);
  });
  it("loads saved prompts from the Lab store and exposes read failures", async () => {
    const root = createPageRoot();

    const lab = await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: null,
      labPromptStore: createFakeLabPromptStore(createLabPromptOptions()),
    });
    await flushPromises();
    expect(requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement).value).toBe(
      "Sample prompt",
    );
    await unmountLab(lab);

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: null,
      labPromptStore: createFakeLabPromptStore(null),
    });
    await flushPromises();
    expect(requiredElement(root, "#live-prompt-message", HTMLElement).textContent).toContain(
      "Could not load Lab prompts",
    );
    expect(requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement).disabled).toBe(true);
  });

  it("shows a failed Start without the Runtime's debug facts", async () => {
    const root = createPageRoot();
    const { runtime, emitStatus } = createDeferredLiveLabRealtimeClient();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();
    await runInAct(() =>
      emitStatus({
        phase: "failed",
        label: "Provider Setup Failed",
        detail: "Sideband ledger failed before the Interview reached live.",
        failureKind: "setup",
        errorText: "Provider/signaling failed: rtc_provider_call sideband ledger stack trace.",
        notice: {
          severity: "warning",
          text: "Provider warning with rtc_provider_call.",
        },
        debugFacts: [
          {
            label: "Runtime Call",
            value: "rtc_provider_call",
          },
        ],
      }),
    );

    expect(requiredElement(root, '[role="status"]', HTMLElement).textContent).toBe(
      "Could Not Start Interview" +
        "The Interview did not reach the expected state. Runtime diagnostics are available outside normal Lab review.",
    );
    expect(root.textContent).not.toContain("rtc_provider_call");
    expect(root.textContent).not.toContain("Sideband ledger");
  });

  it("updates the displayed prompt when the selected prompt file changes before start", async () => {
    const root = createPageRoot();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: null,
      liveInterviewPrompts: createLabPromptOptionsWithSecondFileFirst(),
    });
    expect(settingShown(root, "promptId")).toBe("second-prompt.md");

    await chooseSetting(root, "promptId", "short-form");

    expect(settingShown(root, "promptId")).toBe("short-form.md");
    expect(requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement).value).toBe(
      "Short-form prompt",
    );
  });

  it("restores saved text when the selected prompt is selected again", async () => {
    const root = createPageRoot();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: null,
      liveInterviewPrompts: createLabPromptOptions(),
    });

    await typeInto(
      requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement),
      "Unsaved change",
    );

    await runInAct(() => {
      settingTrigger(root, "promptId").dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
      );
    });

    const selectedItem = requiredElement(
      document.body,
      '[data-lab-setting-option="sample-prompt"][data-state="checked"]',
      HTMLElement,
    );

    await runInAct(() => {
      selectedItem.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }),
      );
    });
    await flushPromises();

    expect(requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement).value).toBe(
      "Sample prompt",
    );
  });

  it("refreshes Transcript review when the Transcripts tab is selected", async () => {
    const root = createPageRoot();
    const interview = createReadableTranscriptInterview();
    const labRuns = createFakeLabRunStore();

    await mountLab({
      appRoot: root,
      labRunStore: labRuns,
      labRealtimeClient: null,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await flushPromises();
    // Lab stores a Run after the page first read the list.
    labRuns.runs.push(interview);

    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    expect(labRuns.listAnswers).toEqual([[], [interview]]);
    expect(root.textContent).toContain("Ended · Manual finish · 1 turns");
    expect(root.textContent).toContain("Ending reasonManual finish");
    expect(requiredElement(root, ".turn-list", HTMLElement).textContent).toBe(
      "PA1. ParticipantIt worked.",
    );
  });

  it("shows each reply's output tokens beside its turn and summarizes them", async () => {
    const root = createPageRoot();

    const interview: LabRunDetail = {
      ...createReadableTranscriptInterview(),
      transcriptTurnCount: 4,
      transcript: {
        turns: [
          { role: "conversationAgent", text: "Opening", outputTokens: 95 },
          { role: "participant", text: "Question" },
          { role: "conversationAgent", text: "Answer", outputTokens: 80 },
          { role: "conversationAgent", text: "Unknown", outputTokens: null },
        ],
      },
      maxOutputTokens: 100,
    };

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore({ runs: [interview] }),
      labRealtimeClient: null,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await flushPromises();
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    const detail = requiredElement(root, ".transcript-detail", HTMLElement);
    expect(detail.tabIndex).toBe(0);
    expect(detail.getAttribute("aria-labelledby")).toBe(
      requiredElement(detail, "h3", HTMLHeadingElement).id,
    );
    expect(
      [...root.querySelectorAll(".turn-list .turn")].map(
        (turn) => turn.querySelector(".turn-usage")?.textContent ?? null,
      ),
    ).toEqual(["95 / 100 output tokens (95%)", null, "80 / 100 output tokens (80%)", null]);

    const summary = requiredElement(root, ".output-usage-summary", HTMLElement);
    expect(summary.textContent).toContain("95 / 100 output tokens (95%)");
    expect(summary.textContent).toContain("2 of 2 responses");
  });

  it("marks ignored participant words and a cut reply beside their turns, and no other turn", async () => {
    const root = createPageRoot();

    const interview: LabRunDetail = {
      ...createReadableTranscriptInterview(),
      transcriptTurnCount: 5,
      transcript: {
        turns: [
          { role: "conversationAgent", text: "Tell me", step: "conversation", cut: true },
          { role: "participant", text: "Leaked words", step: "conversation", ignored: true },
          { role: "participant", text: "My answer", step: "conversation", ignored: false },
          { role: "conversationAgent", text: "Thanks", step: "conversation", cut: false },
          // A turn saved before turns carried their flags.
          { role: "participant", text: "Older answer" },
        ],
      },
    };

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore({ runs: [interview] }),
      labRealtimeClient: null,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await flushPromises();
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    const turns = [...root.querySelectorAll(".turn-list .turn")];

    expect(turns.map((turn) => turn.querySelector(".turn-flag")?.textContent ?? null)).toEqual([
      "Cut",
      "Ignored",
      null,
      null,
      null,
    ]);
    expect(turns.map((turn) => turn.querySelector(".turn-flag")?.getAttribute("title"))).toEqual([
      "Cut before it finished: these are the words it produced by then.",
      "Heard while it could not count as an answer: not counted as a turn.",
      undefined,
      undefined,
      undefined,
    ]);
    expect(turns.map((turn) => turn.querySelector(".turn-text")?.textContent)).toEqual([
      "Tell me",
      "Leaked words",
      "My answer",
      "Thanks",
      "Older answer",
    ]);
    // The step a turn was filed under is named beside its label.
    expect(turns.map((turn) => turn.querySelector(".turn-label")?.getAttribute("title"))).toEqual([
      "1. Interview Agent · step conversation",
      "2. Participant · step conversation",
      "3. Participant · step conversation",
      "4. Interview Agent · step conversation",
      "5. Participant",
    ]);
  });

  it("badges each turn with the step it was filed under, and lists Runtime's usage by component, provider and model, the decision model's included", async () => {
    const root = createPageRoot();
    const observation = (
      componentRole: string,
      provider: string,
      model: string,
      measure: string,
      unit: "token" | "character" | "audio_millisecond",
      quantity: number,
    ) => ({ componentRole, provider, model, measure, unit, quantity });

    const interview: LabRunDetail = {
      ...createReadableTranscriptInterview(),
      transcriptTurnCount: 5,
      transcript: {
        turns: [
          { role: "conversationAgent", text: "Which tool?", step: "opening" },
          { role: "participant", text: "My calendar.", step: "opening" },
          { role: "conversationAgent", text: "What did you", step: "recent_use", cut: true },
          { role: "participant", text: "Booked a call.", step: "recent_use", ignored: false },
          { role: "conversationAgent", text: "Goodbye.", step: "closing" },
        ],
      },
      terminalResult: {
        runId: "transcript-run",
        liveAt: 1_700_000_001_000,
        endedAt: 1_700_000_010_000,
        transcriptSnapshot: { revision: 5, digest: `sha256:${"0".repeat(64)}`, turnCount: 5 },
        transcriptCompleteness: "complete",
        transcriptIncompleteReasons: [],
        runtimeUsage: {
          completeness: "incomplete",
          observations: [
            observation("decision_model", "cerebras", "qwen-3.8-27b", "input_text", "token", 1_240),
            observation("decision_model", "cerebras", "qwen-3.8-27b", "output_text", "token", 18),
            observation("language_model", "cerebras", "qwen-3.8-27b", "input_text", "token", 3_100),
            observation("language_model", "cerebras", "qwen-3.8-27b", "output_text", "token", 96),
            observation(
              "speech_to_text",
              "soniox",
              "stt-rt-v6",
              "input_audio",
              "audio_millisecond",
              41_000,
            ),
            observation("text_to_speech", "soniox", "tts-rt-v2", "input_text", "character", 210),
          ],
        },
        runtimeVersion: null,
        outcome: "completed",
        reason: "agent_requested_end",
      },
    };

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore({ runs: [interview] }),
      labRealtimeClient: null,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await flushPromises();
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    const turns = [...root.querySelectorAll(".turn-list .turn")];
    const of = (selector: string) =>
      turns.map((turn) => turn.querySelector(selector)?.textContent ?? null);

    // Each turn's step, beside its label, which still names it in its title; the flags stay
    // the cut reply's and the ignored words' alone.
    expect(of(".turn-step")).toEqual(["opening", "opening", "recent_use", "recent_use", "closing"]);
    expect(of(".turn-flag")).toEqual([null, null, "Cut", null, null]);
    expect(turns.map((turn) => turn.querySelector(".turn-label")?.getAttribute("title"))).toEqual([
      "1. Interview Agent · step opening",
      "2. Participant · step opening",
      "3. Interview Agent · step recent_use",
      "4. Participant · step recent_use",
      "5. Interview Agent · step closing",
    ]);

    const usage = requiredElement(root, '[aria-label="Runtime usage"]', HTMLElement);
    expect(
      requiredElement(usage, '[data-testid="runtime-usage-completeness"]', HTMLElement).textContent,
    ).toBe("Incomplete: Runtime could not count every provider call.");
    expect([...usage.querySelectorAll("li")].map(({ textContent }) => textContent)).toEqual([
      "decision_model cerebras/qwen-3.8-27b: input_text 1,240 tokens, output_text 18 tokens",
      "language_model cerebras/qwen-3.8-27b: input_text 3,100 tokens, output_text 96 tokens",
      "speech_to_text soniox/stt-rt-v6: input_audio 41,000 ms of audio",
      "text_to_speech soniox/tts-rt-v2: input_text 210 characters",
    ]);
  });

  it("shows a Run its participant left as ended by a disconnect", async () => {
    const root = createPageRoot();

    const interview: LabRunDetail = {
      ...createReadableTranscriptInterview(),
      endReason: "participant_disconnected",
    };

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore({ runs: [interview] }),
      labRealtimeClient: null,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await flushPromises();
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    expect(root.textContent).toContain("Ended · Participant disconnected · 1 turns");
    expect(root.textContent).toContain("Ending reasonParticipant disconnected");
    expect(root.textContent).not.toContain("Runtime failed");
  });

  it("shows a Run whose state Runtime lost as lost, its going live unknown, not as failed to start", async () => {
    const root = createPageRoot();

    const interview: LabRunDetail = {
      ...createReadableTranscriptInterview(),
      outcome: "failed",
      endReason: "runtime_failed",
      terminalResult: {
        runId: "transcript-run",
        outcome: "lost",
        endedAt: 1_700_000_010_000,
        runtimeUsage: { completeness: "incomplete", observations: [] },
        runtimeVersion: null,
      },
    };

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore({ runs: [interview] }),
      labRealtimeClient: null,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await flushPromises();
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    expect(root.textContent).toContain("Failed · Runtime failed · 1 turns");
    expect(
      requiredElement(root, '[data-testid="lab-terminal-outcome"]', HTMLElement).textContent,
    ).toBe("Lost by Runtime");
    expect(root.textContent).toContain("Runtime lost this Run's state");
    expect(root.textContent).toContain("Whether it went live is unknown");
    expect(root.textContent).not.toContain("Failed to start");
  });

  it("shows Transcript load errors without leaving the React tab blank", async () => {
    const root = createPageRoot();

    await mountLab({
      appRoot: root,
      labRunStore: null,
      labRealtimeClient: null,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
    );

    expect(root.textContent).toContain("Could not load Transcripts");
    expect(root.textContent).toContain("Set VITE_LAB_WORKER_URL before loading stored Interviews.");
    expect(root.textContent).toContain("No Lab Runs found");
  });

  /** The page with run A's and run B's reads pending, run B the later choice. */
  async function chooseRunAThenRunB() {
    const root = createPageRoot();
    const reads = createDelayedTranscriptReads();
    await mountLab({
      appRoot: root,
      labRunStore: reads.store,
      labRealtimeClient: null,
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
    );
    await flushPromises();
    reads.delayDetails();

    await runInAct(() => {
      requiredElement(root, '[data-run-id="run-a"]', HTMLButtonElement).click();
      requiredElement(root, '[data-run-id="run-b"]', HTMLButtonElement).click();
    });

    return { root, reads };
  }

  /** What the Transcripts tab shows: each run's selection, the Transcript, and any notice. */
  function shownTranscripts(root: HTMLElement) {
    const run = (runId: string) => {
      const button = requiredElement(root, `[data-run-id="${runId}"]`, HTMLButtonElement);

      return {
        pressed: button.getAttribute("aria-pressed"),
        current: button.getAttribute("aria-current"),
      };
    };

    return {
      runA: run("run-a"),
      runB: run("run-b"),
      transcript: root.querySelector(".turn-list")?.textContent ?? null,
      opening: root.querySelector('article[aria-live="polite"]') !== null,
      alert: root.querySelector('[role="alert"]') !== null,
    };
  }

  /** Run B selected and shown, with no trace of run A's reply. */
  const runBShown = {
    runA: { pressed: "false", current: null },
    runB: { pressed: "true", current: "true" },
    transcript: "PA1. ParticipantTranscript from run B.",
    opening: false,
    alert: false,
  };

  it.each(["success", "failure"] as const)(
    "keeps the latest Transcript selection when an earlier %s arrives first",
    async (earlierResult) => {
      const { root, reads } = await chooseRunAThenRunB();

      await runInAct(() => reads.settleFirst(earlierResult));
      // Run B's read is still pending.
      expect(
        requiredElement(root, '[data-run-id="run-b"]', HTMLButtonElement).getAttribute(
          "aria-pressed",
        ),
      ).toBe("true");
      expect(requiredElement(root, 'article[aria-live="polite"]', HTMLElement).textContent).toBe(
        "Opening Transcript...",
      );
      expect(root.querySelector('[role="alert"]')).toBeNull();

      await runInAct(() => reads.settleSecond());
      expect(shownTranscripts(root)).toEqual(runBShown);
    },
  );

  it.each(["success", "failure"] as const)(
    "keeps the latest Transcript selection when an earlier %s arrives last",
    async (earlierResult) => {
      const { root, reads } = await chooseRunAThenRunB();

      await runInAct(() => reads.settleSecond());
      await runInAct(() => reads.settleFirst(earlierResult));
      expect(shownTranscripts(root)).toEqual(runBShown);
    },
  );

  it("finishes a Transcript refresh after invalidating a pending detail read", async () => {
    const root = createPageRoot();
    const reads = createDelayedTranscriptReads();
    await mountLab({
      appRoot: root,
      labRunStore: reads.store,
      labRealtimeClient: null,
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
    );
    await flushPromises();
    reads.delayDetails();
    await runInAct(() => requiredElement(root, '[data-run-id="run-a"]', HTMLButtonElement).click());
    reads.delayList();

    const refresh = requiredElement(
      root,
      '[data-testid="lab-transcript-refresh"]',
      HTMLButtonElement,
    );

    await runInAct(() => refresh.click());

    expect(refresh.disabled).toBe(true);
    expect(root.querySelector("[data-run-id]")).toBeNull();
    await runInAct(() => reads.settleFirst("success"));
    // The refresh dropped run A's pending read: its reply opens nothing.
    expect(requiredElement(root, "article", HTMLElement).textContent).toContain(
      "Select a Lab Run.",
    );
    expect(refresh.disabled).toBe(true);

    await runInAct(() => reads.settleList());
    expect(root.querySelectorAll("[data-run-id]")).toHaveLength(2);
    expect(refresh.disabled).toBe(false);
    await runInAct(() => reads.settleFirst("success"));
    expect(requiredElement(root, ".turn-list", HTMLElement).textContent).toBe(
      "PA1. ParticipantTranscript from run A.",
    );
    expect(root.querySelector('article[aria-live="polite"]')).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(["success", "failure"] as const)(
    "ignores a pending Transcript %s from an unmounted Lab page",
    async (earlierResult) => {
      const root = createPageRoot();
      const reads = createDelayedTranscriptReads();

      const first = await mountLab({
        appRoot: root,
        labRunStore: reads.store,
        labRealtimeClient: null,
      });
      await runInAct(() =>
        requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
      );
      await flushPromises();
      reads.delayDetails();
      await runInAct(() =>
        requiredElement(root, '[data-run-id="run-a"]', HTMLButtonElement).click(),
      );
      await unmountLab(first);

      await mountLab({
        appRoot: root,
        labRunStore: createFakeLabRunStore(),
        labRealtimeClient: null,
      });
      await runInAct(() =>
        requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).click(),
      );
      await flushPromises();
      await runInAct(() => reads.settleFirst(earlierResult));

      expect(root.querySelector("[data-run-id]")).toBeNull();
      expect(requiredElement(root, "article", HTMLElement).textContent).toContain(
        "Select a Lab Run.",
      );
      expect(root.querySelector('article[aria-live="polite"]')).toBeNull();
      expect(root.querySelector('[role="alert"]')).toBeNull();
    },
  );

  it("keeps Start disabled when the delivered selection catalog cannot be loaded", async () => {
    const root = createPageRoot();
    const { runtime, startRequests } = createControllableLabRealtimeClient();
    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
      labConversationStore: {
        list: async () => {
          throw new TypeError("network interrupted");
        },
      },
    });
    await flushPromises();
    expect(
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).disabled,
    ).toBe(true);
    expect(startRequests).toEqual([]);
  });

  it("snapshots the full edited finish description together with the selected instructions", async () => {
    const root = createPageRoot();
    const { runtime, startRequests } = createControllableLabRealtimeClient();
    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await flushPromises();
    await typeInto(
      requiredElement(root, "#live-finish-description", HTMLTextAreaElement),
      "  Selected finish description.  ",
    );
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();
    expect(startRequests[0]?.runtimeConfig).toMatchObject({
      instructions: "Sample prompt",
      finishToolDescription: "  Selected finish description.  ",
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "realtime", version: 1 },
      },
    });
    expect(requiredElement(root, "#live-finish-description", HTMLTextAreaElement).disabled).toBe(
      true,
    );
  });

  it("starts the Lab Interview with the selected Run settings", async () => {
    const root = createPageRoot();
    const { runtime, startRequests, emitStatus } = createControllableLabRealtimeClient();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await flushPromises();

    for (const [name, value] of [
      ["promptId", "short-form"],
      ["maxDurationMs", String(8 * 60 * 1000)],
      ["reasoningEffort", "high"],
      ["interruption", "allowed"],
      ["language", "fr"],
      ["realtimeModel", "gpt-realtime-2.1"],
      ["voice", "cedar"],
      ["inputNoiseReduction", "near_field"],
      ["semanticVadEagerness", "high"],
    ] as const) {
      await chooseSetting(root, name, value);
    }

    expect(settingShown(root, "maxDurationMs")).toBe("8 minutes");
    expect(settingShown(root, "inputNoiseReduction")).toBe("Near field");
    await typeInto(requiredElement(root, "input[name='speed']", HTMLInputElement), "1.25");
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    expect(startRequests[0]).toMatchObject({
      promptProvenance: {
        promptId: "short-form",
        contentHash: createInterviewPromptProvenance({
          promptId: "short-form",
          content: "Short-form prompt",
        }).contentHash,
      },
      runtimeConfig: {
        instructions: "Short-form prompt",
        maxDurationMs: 8 * 60 * 1000,
        interruption: "allowed",
        language: "fr",
        realtimeSettings: {
          model: "gpt-realtime-2.1",
          reasoningEffort: "high",
          voice: "cedar",
          speed: 1.25,
          inputNoiseReduction: "near_field",
          semanticVadEagerness: "high",
          maxOutputTokens: 700,
          truncation: "auto",
        },
      },
      onRunAllocated: readVitestAsymmetricMatcher(expect.any(Function)),
      onStatus: readVitestAsymmetricMatcher(expect.any(Function)),
    });
    expect(requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement).value).toBe(
      "Short-form prompt",
    );
    expect(runSettingDisabledByName(root)).toEqual({
      conversationSelection: true,
      maxDurationMs: true,
      interruption: true,
      language: true,
      realtimeModel: false,
      reasoningEffort: false,
      voice: false,
      inputNoiseReduction: false,
      semanticVadEagerness: false,
      outputCapMode: false,
      truncation: false,
    });
    await chooseSetting(root, "realtimeModel", "gpt-realtime-2");
    expect(startRequests[0]?.runtimeConfig.realtimeSettings?.model).toBe("gpt-realtime-2.1");
    expect(settingShown(root, "realtimeModel")).toBe("gpt-realtime-2");
    await runInAct(() =>
      emitStatus({ phase: "ended", label: "Ended", detail: "Done.", endStatus: "ended" }),
    );
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();
    expect(startRequests[1]?.runtimeConfig.realtimeSettings?.model).toBe("gpt-realtime-2");
  });

  it("snapshots output controls at Start and applies live edits to the next run", async () => {
    const root = createPageRoot();
    const { runtime, startRequests, emitStatus } = createControllableLabRealtimeClient();
    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await flushPromises();

    const start = () =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement);

    await typeInto(requiredElement(root, "#output-token-cap", HTMLInputElement), "4097");
    expect(start().disabled).toBe(true);

    await typeInto(requiredElement(root, "#output-token-cap", HTMLInputElement), "1024");
    await chooseSetting(root, "truncation", "disabled");
    await runInAct(() => start().click());
    await flushPromises();
    expect(startRequests[0]?.runtimeConfig.realtimeSettings).toMatchObject({
      maxOutputTokens: 1024,
      truncation: "disabled",
    });

    await chooseSetting(root, "outputCapMode", "inf");
    await chooseSetting(root, "truncation", "auto");
    expect(settingShown(root, "outputCapMode")).toBe("Unlimited");
    expect(startRequests[0]?.runtimeConfig.realtimeSettings).toMatchObject({
      maxOutputTokens: 1024,
      truncation: "disabled",
    });
    await runInAct(() =>
      emitStatus({ phase: "ended", label: "Ended", detail: "Done.", endStatus: "ended" }),
    );
    await runInAct(() => start().click());
    await flushPromises();
    expect(startRequests[1]?.runtimeConfig.realtimeSettings).toMatchObject({
      maxOutputTokens: "inf",
      truncation: "auto",
    });
  });

  it("shows actionable recovery when the Runtime Worker service binding is unavailable", async () => {
    const root = createPageRoot();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: {
        async start(request) {
          request.onRunAllocated?.({
            runId: "lab-interview",
            startedAt: 1_700_000_000_000,
          });

          throw new Error(RUNTIME_WORKER_UNAVAILABLE_MESSAGE);
        },
      },
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    expect(root.textContent).toContain("Could Not Start Interview");
    expect(root.textContent).toContain(RUNTIME_WORKER_UNAVAILABLE_MESSAGE);
  });

  it("records no setup failure when setup fails before Lab allocates the Run", async () => {
    const root = createPageRoot();
    const labRuns = createFakeLabRunStore();

    await mountLab({
      appRoot: root,
      labRunStore: labRuns,
      labRealtimeClient: {
        async start() {
          throw new Error("Microphone permission was denied.");
        },
      },
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    expect(labRuns.setupFailureEnds).toEqual([]);
    expect(root.textContent).toContain("Could Not Start Interview");
  });

  it("persists runtime failures with the runtime_failed ending reason", async () => {
    const root = createPageRoot();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_010_000);
    const labRuns = createFakeLabRunStore();

    await mountLab({
      appRoot: root,
      labRunStore: labRuns,
      labRealtimeClient: {
        async start(request) {
          request.onRunAllocated?.({
            runId: "lab-interview",
            startedAt: 1_700_000_000_000,
          });

          throw new Error("Runtime unavailable.");
        },
      },
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    expect(labRuns.setupFailureEnds).toEqual([
      { runId: "lab-interview", endedAt: 1_700_000_010_000 },
    ]);
  });

  it("locks duration while the Lab Interview is starting", async () => {
    const root = createPageRoot();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: createPendingStartLabRealtimeClient().runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );

    expect(runSettingDisabledByName(root)).toEqual({
      conversationSelection: true,
      maxDurationMs: true,
      interruption: true,
      language: true,
      realtimeModel: false,
      reasoningEffort: false,
      voice: false,
      inputNoiseReduction: false,
      semanticVadEagerness: false,
      outputCapMode: true,
      truncation: true,
    });
  });

  it("makes duration editable again after the Interview ends", async () => {
    const root = createPageRoot();
    const { runtime } = createControllableLabRealtimeClient();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();
    expect(settingTrigger(root, "maxDurationMs").disabled).toBe(true);
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-finish-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    expect(settingTrigger(root, "promptId").disabled).toBe(false);
    expect(settingTrigger(root, "maxDurationMs").disabled).toBe(false);
    expect(settingTrigger(root, "reasoningEffort").disabled).toBe(false);

    await chooseSetting(root, "promptId", "short-form");

    expect(requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement).value).toBe(
      "Short-form prompt",
    );
  });

  it("locks session settings while active and unlocks them after automatic completion", async () => {
    const root = createPageRoot();
    const { emitStatus, runtime } = createControllableLabRealtimeClient();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();

    await runInAct(() => emitStatus({ phase: "live", label: "", detail: "" }));
    expect({
      maxDurationMs: settingTrigger(root, "maxDurationMs").disabled,
      outputCapMode: settingTrigger(root, "outputCapMode").disabled,
      truncation: settingTrigger(root, "truncation").disabled,
    }).toEqual({ maxDurationMs: true, outputCapMode: false, truncation: false });

    await runInAct(() => emitStatus({ phase: "ending", label: "", detail: "" }));
    expect({
      maxDurationMs: settingTrigger(root, "maxDurationMs").disabled,
      outputCapMode: settingTrigger(root, "outputCapMode").disabled,
      truncation: settingTrigger(root, "truncation").disabled,
    }).toEqual({ maxDurationMs: true, outputCapMode: true, truncation: true });

    await runInAct(() => {
      emitStatus({
        phase: "ended",
        label: "Ended",
        detail: "The Interview ended and Transcript evidence is ready.",
        endStatus: "ended",
      });
    });

    expect(
      requiredElement(root, '[data-testid="lab-finish-interview"]', HTMLButtonElement).hidden,
    ).toBe(true);
    expect(runSettingDisabledByName(root)).toEqual({
      conversationSelection: false,
      maxDurationMs: false,
      interruption: false,
      language: false,
      realtimeModel: false,
      reasoningEffort: false,
      voice: false,
      inputNoiseReduction: false,
      semanticVadEagerness: false,
      outputCapMode: false,
      truncation: false,
    });
    expect(requiredElement(root, '[role="status"]', HTMLElement).textContent).toContain(
      "Thank you",
    );
  });

  it("keeps the working prompt editable after Start and snapshots text for the next run", async () => {
    const root = createPageRoot();
    const { runtime, startRequests, emitStatus } = createControllableLabRealtimeClient();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });

    const editor = () => requiredElement(root, "#live-prompt-editor", HTMLTextAreaElement);

    const start = () =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement);

    await typeInto(editor(), "Edited before Start\n");
    await runInAct(() => requiredElement(root, ".live-prompt-reload", HTMLButtonElement).click());
    expect(editor().value).toBe("Sample prompt");
    await typeInto(editor(), "Edited before Start\n");
    await runInAct(() => start().click());
    await flushPromises();
    expect(startRequests[0]?.runtimeConfig.instructions).toBe("Edited before Start\n");

    await runInAct(() =>
      emitStatus({ phase: "live", label: "Live", detail: "The Interview is live." }),
    );
    expect(editor().disabled).toBe(false);
    expect(settingTrigger(root, "promptId").disabled).toBe(false);
    await typeInto(editor(), "Changed while live");
    expect(startRequests[0]?.runtimeConfig.instructions).toBe("Edited before Start\n");
    await runInAct(() =>
      emitStatus({ phase: "ended", label: "Ended", detail: "Done.", endStatus: "ended" }),
    );
    await runInAct(() => start().click());
    await flushPromises();
    expect(startRequests[1]?.runtimeConfig.instructions).toBe("Changed while live");
    await chooseSetting(root, "promptId", "short-form");
    await chooseSetting(root, "promptId", "sample-prompt");
    expect(editor().value).toBe("Sample prompt");
  });
});

describe("Interview Lab editors and execution panels", () => {
  /** A Conversation's Realtime entry, as Runtime lists it holding OpenAI's key, or not. */
  const catalogEntry = (
    conversation: string,
    inputContract = `${conversation}-input/v1`,
    held = true,
  ) => ({
    ...realtimeEntry({ held }),
    id: `${conversation}-realtime`,
    name: `${conversation} · realtime`,
    selection: {
      conversation: { id: conversation, version: 1 },
      execution: { id: "realtime", version: 1 },
    },
    inputContract,
  });

  const providerLed = catalogEntry("provider-led");
  // A second Conversation taking the provider-led input, which the same editor serves.
  const other = catalogEntry("other", "provider-led-input/v1");
  const combinations = [providerLed];

  /** Provider-led on Gemini Live, as Runtime lists it holding Google's key. */
  const geminiLive = geminiLiveEntry({ held: true });

  async function mountCombinations(selections: ConversationCatalog["selections"] = combinations) {
    const root = createPageRoot();
    const realtime = createControllableLabRealtimeClient();
    const wsMedia = createControllableLabRealtimeClient<
      Parameters<LabWsMediaClient["start"]>[0]["runtimeConfig"],
      LabOpaqueAgentInput
    >();
    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: realtime.runtime,
      labWsMediaClient: wsMedia.runtime,
      liveInterviewPrompts: createLabPromptOptions(),
      labConversationStore: { list: async () => ({ selections }) },
    });
    await flushPromises();

    const startButton = () =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement);

    return {
      root,
      realtime,
      wsMedia,
      startButton,
      /** The combinations the page offers, as its list shows them. */
      offered: () => settingOptions(root, "conversationSelection"),
      settingNames: () =>
        [...root.querySelectorAll<HTMLElement>(".run-settings [data-lab-run-setting]")].map(
          (trigger) => trigger.dataset["labRunSetting"],
        ),
      choose: (id: string) => chooseSetting(root, "conversationSelection", id),
      fill: (selector: string, value: string) => typeInto(textField(root, selector), value),
      async start() {
        await runInAct(() => startButton().click());
        await flushPromises();
      },
    };
  }

  it("offers exactly the catalog entries whose input format has an editor", async () => {
    const page = await mountCombinations([
      providerLed,
      { ...providerLed, id: "later", inputContract: "later-input/v1" },
      other,
    ]);

    expect((await page.offered()).map(({ value }) => value)).toEqual([
      "provider-led-realtime",
      "other-realtime",
    ]);
    expect(page.root.querySelector('[data-testid="lab-missing-keys"]')).toBeNull();
  });

  it("offers every entry, one Runtime cannot start included, to see its settings and the keys each of its parts lacks, and starts only one it can", async () => {
    const unavailable = catalogEntry("provider-led", "provider-led-input/v1", false);
    // A part a second provider could also serve, as the catalog's contract allows.
    const [model] = unavailable.parts;

    if (model === undefined) throw new Error("Realtime's entry has its model");
    const [openai] = model.providers;

    if (openai === undefined) throw new Error("Realtime's model has its provider");
    const second = {
      ...other,
      id: "other-second",
      name: "other · second",
      parts: [
        {
          part: "model",
          providers: [openai, { ...openai, provider: "second", credential: "SECOND_API_KEY" }],
        },
      ],
    };

    const page = await mountCombinations([unavailable, other, second]);

    // Each entry Runtime cannot start names the keys that would make it available, a part's
    // alternatives together, any one of which serves the part; none is disabled.
    expect(await page.offered()).toEqual([
      {
        value: "provider-led-realtime",
        label: "provider-led · realtime (missing OPENAI_API_KEY)",
        disabled: false,
      },
      { value: "other-realtime", label: "other · realtime", disabled: false },
      {
        value: "other-second",
        label: "other · second (missing OPENAI_API_KEY or SECOND_API_KEY)",
        disabled: false,
      },
    ]);

    // The first entry it can start is selected, with no key missing.
    expect(settingShown(page.root, "conversationSelection")).toBe("other · realtime");
    expect(page.root.querySelector('[data-testid="lab-missing-keys"]')).toBeNull();
    expect(page.startButton().disabled).toBe(false);

    // One Runtime cannot start shows its settings, and the keys each part lacks, and only its
    // Start is disabled.
    await page.choose("provider-led-realtime");
    expect(settingShown(page.root, "conversationSelection")).toBe(
      "provider-led · realtime (missing OPENAI_API_KEY)",
    );
    expect(page.settingNames()).toContain("realtimeModel");
    expect(settingTrigger(page.root, "realtimeModel").disabled).toBe(false);
    expect(page.startButton().disabled).toBe(true);
    const missingKeys = () =>
      requiredElement(page.root, '[data-testid="lab-missing-keys"]', HTMLElement);
    const missingParts = () =>
      [...missingKeys().querySelectorAll<HTMLElement>("li")].map((part) => part.textContent);
    expect(missingParts()).toEqual(["model: OPENAI_API_KEY"]);
    expect(missingKeys().textContent).toContain(addMissingKeys);

    await page.choose("other-second");
    expect(missingParts()).toEqual(["model: OPENAI_API_KEY or SECOND_API_KEY"]);
    expect(page.startButton().disabled).toBe(true);

    await page.choose("other-realtime");
    await page.start();
    expect(page.realtime.startRequests.map(({ runtimeConfig }) => runtimeConfig.selection)).toEqual(
      [other.selection],
    );
  });

  it("offers no Start when Runtime can start none of the entries", async () => {
    const page = await mountCombinations([
      catalogEntry("provider-led", "provider-led-input/v1", false),
    ]);

    expect(page.startButton().disabled).toBe(true);
  });

  it("edits the provider-led setup: its instructions, finish description and maximum closing duration, checked by its builder", async () => {
    const page = await mountCombinations();
    const client = page.realtime;
    await page.choose("provider-led-realtime");
    expect(requiredElement(page.root, "#live-prompt-editor", HTMLTextAreaElement).value).toBe(
      "Sample prompt",
    );
    // No farewell unless one is typed.
    expect(requiredElement(page.root, "#live-farewell", HTMLInputElement).value).toBe("");
    expect(
      requiredElement(page.root, '[data-testid="maximum-closing-duration"]', HTMLInputElement)
        .value,
    ).toBe("45");
    await page.fill('[data-testid="maximum-closing-duration"]', "20");
    await page.fill("#live-prompt-editor", " ");
    expect(page.startButton().disabled).toBe(true);
    await page.fill("#live-prompt-editor", "Edited instructions");
    await page.fill("#live-finish-description", "");
    expect(page.startButton().disabled).toBe(true);
    await page.fill("#live-finish-description", "Edited finish description");
    await page.start();
    expect(client.startRequests.length).toBe(1);
    expect(client.startRequests[0]?.runtimeConfig).toMatchObject({
      instructions: "Edited instructions",
      finishToolDescription: "Edited finish description",
      farewell: "",
      maxDurationMs: 300_000,
      maximumClosingDurationMs: 20_000,
      selection: providerLed.selection,
    });
  });

  it("sends the farewell exactly as typed, and a blank farewell as none without blocking the start", async () => {
    const page = await mountCombinations();
    const client = page.realtime;
    await page.fill("#live-farewell", " ");
    expect(page.startButton().disabled).toBe(false);
    const farewell = "  Thank you for your time. Goodbye.  ";
    await page.fill("#live-farewell", farewell);
    await page.start();
    expect(client.startRequests[0]?.runtimeConfig).toMatchObject({
      instructions: "Sample prompt",
      finishToolDescription: defaultFarewellFinishToolDescription,
      farewell,
      maximumClosingDurationMs: 45_000,
      selection: providerLed.selection,
    });
  });

  it("swaps the default finish tool description when farewell is filled or cleared, without overwriting user edits", async () => {
    const page = await mountCombinations();
    const finishDescription = () =>
      requiredElement(page.root, "#live-finish-description", HTMLTextAreaElement).value;

    expect(finishDescription()).toBe(defaultFinishToolDescription);

    // Whitespace-only farewell is treated as no farewell.
    await page.fill("#live-farewell", "   ");
    expect(finishDescription()).toBe(defaultFinishToolDescription);

    // Entering a farewell switches to the farewell-appropriate default.
    await page.fill("#live-farewell", "Thank you. Goodbye.");
    expect(finishDescription()).toBe(defaultFarewellFinishToolDescription);

    // Clearing farewell switches back to the without-farewell default.
    await page.fill("#live-farewell", "");
    expect(finishDescription()).toBe(defaultFinishToolDescription);

    // Entering farewell again switches back, then a user edit is preserved when clearing or refilling.
    await page.fill("#live-farewell", "Thank you. Goodbye.");
    expect(finishDescription()).toBe(defaultFarewellFinishToolDescription);
    await page.fill("#live-finish-description", "Custom finish description");
    await page.fill("#live-farewell", "");
    expect(finishDescription()).toBe("Custom finish description");
    await page.fill("#live-farewell", "Another farewell.");
    expect(finishDescription()).toBe("Custom finish description");
  });

  it("shows the Realtime panel's settings for every Conversation and starts with them", async () => {
    const page = await mountCombinations();

    await page.choose("provider-led-realtime");
    expect(page.settingNames()).toEqual([
      "conversationSelection",
      "maxDurationMs",
      "interruption",
      "language",
      "realtimeModel",
      "reasoningEffort",
      "voice",
      "inputNoiseReduction",
      "semanticVadEagerness",
      "outputCapMode",
      "truncation",
    ]);
    // The settings are their Radix controls alone, with no hidden native copy beside them.
    expect(page.root.querySelectorAll("select")).toHaveLength(0);

    await page.fill("#output-token-cap", "0");
    expect(page.startButton().disabled).toBe(true);
    await page.fill("#output-token-cap", "512");
    await page.start();
    const config = page.realtime.startRequests[0]?.runtimeConfig;
    // Not allowed and English unless the run chooses otherwise, and every one of Realtime's
    // settings, at the values Runtime's catalog recommends unless the panel changed them.
    expect(config).toMatchObject({
      interruption: "not_allowed",
      language: "en",
      realtimeSettings: {
        model: "gpt-realtime-2.1",
        reasoningEffort: "low",
        voice: "marin",
        speed: 1,
        inputNoiseReduction: "far_field",
        semanticVadEagerness: "low",
        maxOutputTokens: 512,
        truncation: "auto",
      },
    });
    expect(config).not.toHaveProperty("reasoningEffort");
  });

  it("reads each of Realtime's choices, bounds and starting values from Runtime's catalog, its reasoning effort's `none` included", async () => {
    const page = await mountCombinations();

    expect((await settingOptions(page.root, "reasoningEffort")).map(({ value }) => value)).toEqual([
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    await chooseSetting(page.root, "reasoningEffort", "none");
    await page.start();
    expect(page.realtime.startRequests[0]?.runtimeConfig.realtimeSettings).toMatchObject({
      reasoningEffort: "none",
    });
  });

  it("offers what the catalog offers, starting from what it recommends, and holds an output limit to its bounds", async () => {
    // An entry whose provider offers fewer voices, a narrower output limit and no unlimited one,
    // and recommends other values: the panel follows it, whatever Lab offered before.
    const { schema: realtimeSchema } = providerLed.executionSettings;
    const properties = Schema.decodeUnknownSync(
      Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Json) }),
    )(realtimeSchema).properties;
    const settingsSchema = {
      ...realtimeSchema,
      properties: {
        ...properties,
        voice: { type: "string", enum: ["cedar", "marin"] },
        maxOutputTokens: { type: "integer", minimum: 16, maximum: 2048 },
      },
    };
    const recommended = {
      ...providerLed.executionSettings.recommended,
      voice: "cedar",
      reasoningEffort: "medium",
      maxOutputTokens: 1024,
    };
    const narrowed = {
      ...providerLed,
      parts: providerLed.parts.map((part) => ({
        ...part,
        providers: part.providers.map((provider) => ({ ...provider, settingsSchema, recommended })),
      })),
    };
    const page = await mountCombinations([narrowed]);

    expect((await settingOptions(page.root, "voice")).map(({ value }) => value)).toEqual([
      "cedar",
      "marin",
    ]);
    expect((await settingOptions(page.root, "outputCapMode")).map(({ value }) => value)).toEqual([
      "finite",
    ]);
    expect(settingShown(page.root, "voice")).toBe("cedar");
    expect(settingShown(page.root, "reasoningEffort")).toBe("medium");
    expect(textField(page.root, "#output-token-cap").value).toBe("1024");

    await page.fill("#output-token-cap", "4096");
    expect(page.startButton().disabled).toBe(true);
    expect(page.root.querySelector('[role="alert"]')?.textContent).toBe(
      "Enter a whole number from 16 to 2048.",
    );
    await page.fill("#output-token-cap", "2048");
    await page.start();
    expect(page.realtime.startRequests[0]?.runtimeConfig.realtimeSettings).toMatchObject({
      voice: "cedar",
      reasoningEffort: "medium",
      maxOutputTokens: 2048,
    });
  });

  it("offers the languages the selected entry's providers support, and keeps the one chosen while they support it", async () => {
    const frenchOnly = {
      ...geminiLive,
      parts: geminiLive.parts.map((part) => ({
        ...part,
        providers: part.providers.map((provider) => ({
          ...provider,
          languages: { supported: ["fr"] },
        })),
      })),
    };
    const page = await mountCombinations([providerLed, frenchOnly]);

    expect(await settingOptions(page.root, "language")).toEqual([
      { value: "en", label: "English", disabled: false },
      { value: "fr", label: "French", disabled: false },
    ]);
    expect(settingShown(page.root, "language")).toBe("English");

    // An entry that supports French alone takes French; back on one that supports both, French
    // stays chosen.
    await page.choose("provider-led-gemini-live");
    expect(await settingOptions(page.root, "language")).toEqual([
      { value: "fr", label: "French", disabled: false },
    ]);
    expect(settingShown(page.root, "language")).toBe("French");
    await page.choose("provider-led-realtime");
    expect(settingShown(page.root, "language")).toBe("French");
    await page.start();
    expect(page.realtime.startRequests[0]?.runtimeConfig.language).toBe("fr");
  });

  it("starts nothing on an entry whose settings Lab cannot read from the catalog, and says so", async () => {
    const unreadable = {
      ...providerLed,
      parts: providerLed.parts.map((part) => ({
        ...part,
        providers: part.providers.map((provider) => ({ ...provider, recommended: {} })),
      })),
    };
    const page = await mountCombinations([unreadable]);

    expect(page.settingNames()).not.toContain("realtimeModel");
    expect(page.startButton().disabled).toBe(true);
    expect(page.root.querySelector('[role="alert"]')?.textContent).toBe(
      "Lab cannot read provider-led · realtime's settings from Runtime's catalog. Refresh to retry.",
    );
  });

  it("shows the Gemini Live panel in place of Realtime's when Gemini Live is selected, and starts each run with its settings as they are at Start", async () => {
    const page = await mountCombinations([providerLed, geminiLive]);

    await page.choose("provider-led-gemini-live");
    // The shared controls stay; Realtime's give way to Gemini Live's own.
    expect(page.settingNames()).toEqual([
      "conversationSelection",
      "maxDurationMs",
      "interruption",
      "language",
      "geminiModel",
      "geminiVoice",
      "endOfSpeechSensitivity",
    ]);
    expect(settingShown(page.root, "geminiModel")).toBe("gemini-4-live");
    expect(page.root.querySelector("#output-token-cap")).toBeNull();
    expect(settingShown(page.root, "geminiVoice")).toBe("Kore");
    expect(settingShown(page.root, "endOfSpeechSensitivity")).toBe("Low");
    const silence = () => textField(page.root, "#gemini-silence-duration");
    expect(silence().value).toBe("2000");

    // Untouched, the panel starts with every setting the catalog recommends, its model included.
    await page.start();
    expect(page.wsMedia.startRequests[0]?.runtimeConfig).toMatchObject({
      selection: geminiLive.selection,
      interruption: "not_allowed",
      language: "en",
      executionSettings: {
        model: "gemini-4-live",
        voice: "Kore",
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        silenceDurationMs: 2_000,
      },
    });
    // A Run keeps the settings it opened with: they are locked until it ends.
    expect(settingTrigger(page.root, "geminiVoice").disabled).toBe(true);
    expect(settingTrigger(page.root, "endOfSpeechSensitivity").disabled).toBe(true);
    expect(silence().disabled).toBe(true);
    await runInAct(() =>
      page.wsMedia.emitStatus({
        phase: "ended",
        label: "Ended",
        detail: "Done.",
        endStatus: "ended",
      }),
    );
    expect(settingTrigger(page.root, "geminiVoice").disabled).toBe(false);

    await chooseSetting(page.root, "geminiVoice", "Puck");
    await chooseSetting(page.root, "endOfSpeechSensitivity", "END_SENSITIVITY_HIGH");
    expect(settingShown(page.root, "endOfSpeechSensitivity")).toBe("High");
    // A silence outside 300 to 5000 ms, or not whole, keeps the run from starting.
    for (const invalid of ["250", "5100", "1200.5", ""]) {
      await page.fill("#gemini-silence-duration", invalid);
      expect(page.startButton().disabled).toBe(true);
      expect(page.root.querySelector('[role="alert"]')?.textContent).toBe(
        "Enter a whole number from 300 to 5000.",
      );
    }

    await page.fill("#gemini-silence-duration", "1200");
    expect(page.startButton().disabled).toBe(false);
    await chooseSetting(page.root, "interruption", "allowed");
    await page.start();
    expect(page.wsMedia.startRequests[1]?.runtimeConfig).toMatchObject({
      interruption: "allowed",
      executionSettings: {
        model: "gemini-4-live",
        voice: "Puck",
        endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
        silenceDurationMs: 1_200,
      },
    });
    expect(page.realtime.startRequests).toEqual([]);
  });

  it("shows the Cascade panel with its three parts' settings and the recommended voice first, and starts each run with one group per part", async () => {
    const cascade = cascadeEntry({ soniox: true, cerebras: true });
    const page = await mountCombinations([providerLed, cascade]);

    await page.choose("provider-led-cascade");
    expect(page.settingNames()).toEqual([
      "conversationSelection",
      "maxDurationMs",
      "interruption",
      "language",
      "cascadeSpeechInputProvider",
      "cascadeSpeechInputModel",
      "endpointLatencyAdjustmentLevel",
      "cascadeLanguageModelProvider",
      "cascadeReasoningEffort",
      "cascadeSpeechOutputProvider",
      "cascadeVoice",
    ]);
    // Each part starts on its first provider, the one whose settings the whole recommended ones
    // name.
    expect(settingShown(page.root, "cascadeSpeechInputProvider")).toBe("Soniox");
    expect(settingShown(page.root, "cascadeLanguageModelProvider")).toBe("Cerebras");
    expect(settingShown(page.root, "cascadeSpeechOutputProvider")).toBe("Soniox");
    expect(settingShown(page.root, "cascadeSpeechInputModel")).toBe("stt-rt-v6");
    expect(textField(page.root, "#cascade-endpoint-sensitivity").value).toBe("-0.3");
    expect(textField(page.root, "#cascade-max-endpoint-delay").value).toBe("3000");
    expect(settingShown(page.root, "cascadeReasoningEffort")).toBe("none");
    expect(settingShown(page.root, "cascadeVoice")).toBe("Adrian");

    // The voice picker offers the recommended voice first, then every other one, grouped by
    // initial in alphabetical order.
    await openSetting(page.root, "cascadeVoice");
    // Each group is read by the label shown over it.
    const listbox = requiredElement(document.body, '[role="listbox"]', HTMLElement);
    const groups = [...listbox.querySelectorAll<HTMLElement>('[role="group"]')].map(
      (group) => document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent,
    );
    await runInAct(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(groups[0]).toBe("Recommended");
    expect(groups.slice(1)).toEqual(
      groups.slice(1).toSorted((a = "", b = "") => a.localeCompare(b, "en")),
    );
    const voices = (await settingOptions(page.root, "cascadeVoice")).map(({ value }) => value);
    expect(voices[0]).toBe("Adrian");
    expect(voices.slice(1)).toEqual(
      voices.slice(1).toSorted((a = "", b = "") => a.localeCompare(b, "en")),
    );
    expect(voices.filter((voice) => voice === "Adrian")).toHaveLength(1);

    // Untouched, the panel starts with every setting each part recommends.
    await page.start();
    expect(page.wsMedia.startRequests[0]?.runtimeConfig).toMatchObject({
      selection: cascade.selection,
      language: "en",
      executionSettings: {
        speechInput: {
          provider: "soniox",
          model: "stt-rt-v6",
          endpointSensitivity: -0.3,
          maxEndpointDelayMs: 3_000,
          endpointLatencyAdjustmentLevel: 0,
        },
        languageModel: { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "none" },
        speechOutput: { provider: "soniox", model: "tts-rt-v2", voice: "Adrian" },
      },
    });
    // A Run keeps the settings it opened with: they are locked until it ends.
    expect(settingTrigger(page.root, "cascadeVoice").disabled).toBe(true);
    expect(textField(page.root, "#cascade-endpoint-sensitivity").disabled).toBe(true);
    await runInAct(() =>
      page.wsMedia.emitStatus({
        phase: "ended",
        label: "Ended",
        detail: "Done.",
        endStatus: "ended",
      }),
    );

    await chooseSetting(page.root, "cascadeSpeechInputModel", "stt-rt-v5");
    await chooseSetting(page.root, "endpointLatencyAdjustmentLevel", "2");
    await chooseSetting(page.root, "cascadeReasoningEffort", "medium");
    await chooseSetting(page.root, "cascadeVoice", "Manon");
    // A sensitivity outside -1 to 1, or a delay outside 500 to 3000 ms or not whole, keeps the run
    // from starting.
    for (const invalid of ["-1.5", "2", ""]) {
      await page.fill("#cascade-endpoint-sensitivity", invalid);
      expect(page.startButton().disabled).toBe(true);
      expect(page.root.querySelector('[role="alert"]')?.textContent).toBe(
        "Enter a number from -1 to 1.",
      );
    }
    await page.fill("#cascade-endpoint-sensitivity", "0.4");
    for (const invalid of ["400", "3100", "1200.5"]) {
      await page.fill("#cascade-max-endpoint-delay", invalid);
      expect(page.startButton().disabled).toBe(true);
      expect(page.root.querySelector('[role="alert"]')?.textContent).toBe(
        "Enter a whole number from 500 to 3000.",
      );
    }
    await page.fill("#cascade-max-endpoint-delay", "1500");
    expect(page.startButton().disabled).toBe(false);
    await page.start();
    expect(page.wsMedia.startRequests[1]?.runtimeConfig.executionSettings).toEqual({
      speechInput: {
        provider: "soniox",
        model: "stt-rt-v5",
        endpointSensitivity: 0.4,
        maxEndpointDelayMs: 1_500,
        endpointLatencyAdjustmentLevel: 2,
      },
      languageModel: { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "medium" },
      speechOutput: { provider: "soniox", model: "tts-rt-v2", voice: "Manon" },
    });
    expect(page.realtime.startRequests).toEqual([]);
  });

  it("switches each of Cascade's parts to its second provider, showing that provider's settings, its voices in the Run's language and the key the chosen providers lack", async () => {
    // Runtime holds Soniox's and Cerebras's keys only: Gradium and OpenAI can be chosen, not run.
    const cascade = cascadeEntry({ soniox: true, cerebras: true });
    const page = await mountCombinations([providerLed, cascade]);
    const missingParts = () =>
      [...page.root.querySelectorAll<HTMLElement>('[data-testid="lab-missing-keys"] li')].map(
        (part) => part.textContent,
      );

    await page.choose("provider-led-cascade");
    expect(missingParts()).toEqual([]);
    expect(page.startButton().disabled).toBe(false);
    expect(
      (await settingOptions(page.root, "cascadeSpeechInputProvider")).map(({ label }) => label),
    ).toEqual(["Soniox", "Gradium"]);

    // Gradium's speech-to-text: its delay and Cascade's turn rule, at the values it recommends.
    await chooseSetting(page.root, "cascadeSpeechInputProvider", "gradium");
    expect(page.settingNames()).toEqual([
      "conversationSelection",
      "maxDurationMs",
      "interruption",
      "language",
      "cascadeSpeechInputProvider",
      "cascadeSpeechInputModel",
      "gradiumDelayInFrames",
      "gradiumTurnHorizon",
      "gradiumTurnSteps",
      "cascadeLanguageModelProvider",
      "cascadeReasoningEffort",
      "cascadeSpeechOutputProvider",
      "cascadeVoice",
    ]);
    expect(settingShown(page.root, "cascadeSpeechInputModel")).toBe("default");
    expect(settingShown(page.root, "gradiumDelayInFrames")).toBe("10");
    expect(settingShown(page.root, "gradiumTurnHorizon")).toBe("2");
    expect(textField(page.root, "#cascade-turn-threshold").value).toBe("0.5");
    expect(settingShown(page.root, "gradiumTurnSteps")).toBe("3");
    expect(
      (await settingOptions(page.root, "gradiumDelayInFrames")).map(({ value }) => value),
    ).toEqual(["7", "8", "10", "12", "14", "16", "20", "24", "36", "48"]);
    expect(
      (await settingOptions(page.root, "gradiumTurnHorizon")).map(({ value }) => value),
    ).toEqual(["0.5", "1", "2", "3"]);
    // Runtime lacks Gradium's key: only that part is named, and Start is disabled.
    expect(missingParts()).toEqual(["speechInput: GRADIUM_API_KEY"]);
    expect(page.startButton().disabled).toBe(true);

    // OpenAI's model, with every reasoning effort it takes.
    await chooseSetting(page.root, "cascadeLanguageModelProvider", "openai");
    expect(
      (await settingOptions(page.root, "cascadeReasoningEffort")).map(({ value }) => value),
    ).toEqual(["none", "minimal", "low", "medium", "high", "xhigh"]);
    expect(settingShown(page.root, "cascadeReasoningEffort")).toBe("none");

    // Gradium's voices, each of which speaks one language: English offers Everly alone.
    await chooseSetting(page.root, "cascadeSpeechOutputProvider", "gradium");
    expect(settingShown(page.root, "cascadeVoice")).toBe("Everly");
    expect((await settingOptions(page.root, "cascadeVoice")).map(({ value }) => value)).toEqual([
      "Everly",
    ]);
    expect(missingParts()).toEqual([
      "speechInput: GRADIUM_API_KEY",
      "languageModel: OPENAI_API_KEY",
      "speechOutput: GRADIUM_API_KEY",
    ]);

    // French switches to Manon, French's voice, and offers it alone.
    await chooseSetting(page.root, "language", "fr");
    expect(settingShown(page.root, "cascadeVoice")).toBe("Manon");
    expect((await settingOptions(page.root, "cascadeVoice")).map(({ value }) => value)).toEqual([
      "Manon",
    ]);

    await chooseSetting(page.root, "gradiumDelayInFrames", "24");
    await chooseSetting(page.root, "gradiumTurnHorizon", "1");
    await chooseSetting(page.root, "gradiumTurnSteps", "5");
    await chooseSetting(page.root, "cascadeReasoningEffort", "minimal");
    // A threshold outside 0 to 1 keeps the run from starting, whatever the keys.
    await page.fill("#cascade-turn-threshold", "1.2");
    expect(page.root.querySelector('[role="alert"]')?.textContent).toBe(
      "Enter a number from 0 to 1.",
    );
    await page.fill("#cascade-turn-threshold", "0.7");

    // Back on Soniox's parts, each keeps the settings it was left at, and the run starts with
    // Gradium's speech-to-text alone, whose key is still missing: so back to Soniox's too.
    await chooseSetting(page.root, "cascadeSpeechOutputProvider", "soniox");
    expect(settingShown(page.root, "cascadeVoice")).toBe("Adrian");
    await chooseSetting(page.root, "cascadeLanguageModelProvider", "cerebras");
    expect(settingShown(page.root, "cascadeReasoningEffort")).toBe("none");
    expect(missingParts()).toEqual(["speechInput: GRADIUM_API_KEY"]);
    await chooseSetting(page.root, "cascadeSpeechInputProvider", "soniox");
    expect(missingParts()).toEqual([]);
    await page.start();
    expect(page.wsMedia.startRequests[0]?.runtimeConfig).toMatchObject({
      language: "fr",
      executionSettings: {
        speechInput: { provider: "soniox", model: "stt-rt-v6" },
        languageModel: { provider: "cerebras", reasoningEffort: "none" },
        speechOutput: { provider: "soniox", voice: "Adrian" },
      },
    });
  });

  it("starts Cascade on Gradium and OpenAI Responses, chosen first when Runtime holds only their keys", async () => {
    const cascade = cascadeEntry({ soniox: false, cerebras: false, gradium: true, openai: true });
    const page = await mountCombinations([providerLed, cascade]);

    await page.choose("provider-led-cascade");
    // Each part starts on its first provider whose key Runtime holds.
    expect(settingShown(page.root, "cascadeSpeechInputProvider")).toBe("Gradium");
    expect(settingShown(page.root, "cascadeLanguageModelProvider")).toBe("OpenAI");
    expect(settingShown(page.root, "cascadeSpeechOutputProvider")).toBe("Gradium");
    expect(page.root.querySelector('[data-testid="lab-missing-keys"]')).toBeNull();

    await chooseSetting(page.root, "language", "fr");
    await chooseSetting(page.root, "cascadeReasoningEffort", "high");
    await page.start();
    expect(page.wsMedia.startRequests[0]?.runtimeConfig).toMatchObject({
      selection: cascade.selection,
      language: "fr",
      executionSettings: {
        speechInput: {
          provider: "gradium",
          model: "default",
          delayInFrames: 10,
          turnHorizon: 2,
          turnThreshold: 0.5,
          turnSteps: 3,
        },
        languageModel: {
          provider: "openai",
          model: "gpt-5.4-mini-2026-03-17",
          reasoningEffort: "high",
        },
        speechOutput: { provider: "gradium", model: "default", voice: "Manon" },
      },
    });
  });

  it("offers Cascade without its keys, with its panel and the key each part lacks, and starts nothing", async () => {
    const page = await mountCombinations([
      providerLed,
      cascadeEntry({ soniox: false, cerebras: false }),
    ]);

    // Any of a part's providers would serve it.
    expect((await page.offered()).map(({ label }) => label)).toEqual([
      "provider-led · realtime",
      "Provider-led · Cascade (missing SONIOX_API_KEY or GRADIUM_API_KEY; CEREBRAS_API_KEY or OPENAI_API_KEY)",
    ]);
    await page.choose("provider-led-cascade");
    expect(page.settingNames()).toContain("cascadeVoice");
    expect(settingTrigger(page.root, "cascadeVoice").disabled).toBe(false);
    expect(
      [...page.root.querySelectorAll<HTMLElement>('[data-testid="lab-missing-keys"] li')].map(
        (part) => part.textContent,
      ),
    ).toEqual([
      "speechInput: SONIOX_API_KEY",
      "languageModel: CEREBRAS_API_KEY",
      "speechOutput: SONIOX_API_KEY",
    ]);
    expect(page.startButton().disabled).toBe(true);
  });

  it("shows the credential a Start was refused for", async () => {
    const page = await mountCombinations();
    await page.choose("provider-led-realtime");
    await page.start();
    await runInAct(() =>
      page.realtime.emitStatus({
        phase: "failed",
        failureKind: "setup",
        label: "Interview Failed",
        detail: "The experiment records contain the authoritative Runtime outcome.",
        startRefusal: "missing_credentials:OPENAI_API_KEY",
      }),
    );
    await flushPromises();
    const status = requiredElement(page.root, '[role="status"]', HTMLElement);
    expect(status.textContent).toContain("missing_credentials:OPENAI_API_KEY");
  });

  /** TypeSafe Jev's decision model, as its catalog entry would advertise it: a threshold to set. */
  const typesafeJev = (held: boolean) => ({
    provider: "typesafe",
    credential: "TYPESAFE_API_KEY",
    held,
    settingsSchema: {
      type: "object",
      properties: {
        provider: { type: "string", enum: ["typesafe"] },
        model: { type: "string", enum: ["jev-latest"] },
        threshold: { type: "number", minimum: 0, maximum: 1 },
      },
      required: ["provider", "model", "threshold"],
      additionalProperties: false,
    },
    recommended: { provider: "typesafe", model: "jev-latest", threshold: 0.5 },
  });

  /**
   * Ordered steps on Cascade whose decision model offers Cerebras and OpenAI, as the catalog lists
   * them, then the TypeSafe Jev given, if any, and no other.
   */
  function orderedStepsEntry(
    state: Parameters<typeof orderedStepsCascadeEntry>[0],
    typesafe?: ReturnType<typeof typesafeJev>,
  ) {
    const entry = orderedStepsCascadeEntry(state);

    return {
      ...entry,
      parts: entry.parts.map((part) =>
        part.part === "decisionModel"
          ? {
              ...part,
              providers: [
                ...part.providers.filter(({ provider }) =>
                  ["cerebras", "openai"].includes(provider),
                ),
                ...(typesafe === undefined ? [] : [typesafe]),
              ],
            }
          : part,
      ),
    };
  }

  /** Each part's recommended settings on Soniox's and Cerebras's, as the Start carries them. */
  const recommendedCascadeSettings = {
    speechInput: {
      provider: "soniox",
      model: "stt-rt-v6",
      endpointSensitivity: -0.3,
      maxEndpointDelayMs: 3_000,
      endpointLatencyAdjustmentLevel: 0,
    },
    languageModel: { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "none" },
    speechOutput: { provider: "soniox", model: "tts-rt-v2", voice: "Adrian" },
  };

  /** The starter's input, as the ordered-steps editor makes it, untouched. */
  const starterInput = {
    contract: "ordered-steps-input/v1",
    instructions: orderedStepsStarterTexts.instructions,
    durationMs: 300_000,
    farewell: orderedStepsStarterTexts.farewell,
    stepCompleteDescription: orderedStepsStarterTexts.stepCompleteDescription,
    wantsToStopDescription: orderedStepsStarterTexts.wantsToStopDescription,
    steps: [
      { id: "opening", instructions: orderedStepsStarterTexts.steps.opening, maxTurns: 1 },
      { id: "recent_use", instructions: orderedStepsStarterTexts.steps.recentUse, maxTurns: 2 },
      { id: "friction", instructions: orderedStepsStarterTexts.steps.friction, maxTurns: 2 },
      { id: "value", instructions: orderedStepsStarterTexts.steps.value, maxTurns: 2 },
    ],
  };

  /** The ordered-step form as the page shows it: each step's ID and turns, in order. */
  function shownSteps(root: HTMLElement) {
    return [...root.querySelectorAll<HTMLElement>(".ordered-step")].map((step) => {
      const field = (suffix: string) => {
        const found = step.querySelector(`[id$="-${suffix}"]`);

        if (!(found instanceof HTMLInputElement)) throw new Error(`Missing a step's ${suffix}`);

        return found;
      };

      return {
        id: field("id").value,
        maxTurns: field("unbounded").checked ? "unbounded" : field("max-turns").value,
      };
    });
  }

  /** A step's field, by the step's place in the form and the field's name. */
  function stepField(root: HTMLElement, place: number, suffix: string) {
    const step = root.querySelectorAll<HTMLElement>(".ordered-step")[place - 1];
    const field = step?.querySelector(`[id$="-${suffix}"]`);

    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) return field;
    throw new Error(`Missing step ${place}'s ${suffix}`);
  }

  /** The button a participant hears as `name`, by its accessible label. */
  function labelledButton(root: HTMLElement, name: string): HTMLButtonElement {
    return requiredElement(root, `button[aria-label="${name}"]`, HTMLButtonElement);
  }

  /** What the form says keeps it from starting, if anything. */
  function formProblem(root: HTMLElement): string | null {
    return root.querySelector('[data-testid="ordered-steps-problem"]')?.textContent ?? null;
  }

  it("offers Ordered steps · Cascade beside provider-led's, with its starter, four Cascade pickers and no saved prompt", async () => {
    const page = await mountCombinations([
      providerLed,
      cascadeEntry({ soniox: true, cerebras: true }),
      orderedStepsEntry({ soniox: true, cerebras: true }),
    ]);

    expect((await page.offered()).map(({ value }) => value)).toEqual([
      "provider-led-realtime",
      "provider-led-cascade",
      "ordered-steps-cascade",
    ]);
    await page.choose("ordered-steps-cascade");

    // Cascade's panel with its fourth part, the decision model, after the model.
    expect(page.settingNames()).toEqual([
      "conversationSelection",
      "maxDurationMs",
      "interruption",
      "language",
      "cascadeSpeechInputProvider",
      "cascadeSpeechInputModel",
      "endpointLatencyAdjustmentLevel",
      "cascadeLanguageModelProvider",
      "cascadeReasoningEffort",
      "cascadeDecisionModelProvider",
      "cascadeSpeechOutputProvider",
      "cascadeVoice",
    ]);
    expect(settingShown(page.root, "cascadeDecisionModelProvider")).toBe("Cerebras");
    expect(
      (await settingOptions(page.root, "cascadeDecisionModelProvider")).map(({ label }) => label),
    ).toEqual(["Cerebras", "OpenAI"]);
    expect(page.root.querySelector("#cascade-decision-threshold")).toBeNull();

    // The starter, and none of the saved prompts' controls: no picker, reload or Save As.
    expect(textField(page.root, "#ordered-steps-instructions").value).toBe(
      orderedStepsStarterTexts.instructions,
    );
    expect(textField(page.root, "#ordered-steps-step-complete").value).toBe(
      orderedStepsStarterTexts.stepCompleteDescription,
    );
    expect(textField(page.root, "#ordered-steps-wants-to-stop").value).toBe(
      orderedStepsStarterTexts.wantsToStopDescription,
    );
    expect(textField(page.root, "#live-farewell").value).toBe(orderedStepsStarterTexts.farewell);
    expect(textField(page.root, '[data-testid="maximum-closing-duration"]').value).toBe("");
    expect(shownSteps(page.root)).toEqual([
      { id: "opening", maxTurns: "1" },
      { id: "recent_use", maxTurns: "2" },
      { id: "friction", maxTurns: "2" },
      { id: "value", maxTurns: "2" },
    ]);
    expect(
      ['[data-lab-run-setting="promptId"]', "#live-prompt-editor", "#live-finish-description"].map(
        (selector) => page.root.querySelector(selector),
      ),
    ).toEqual([null, null, null]);
    expect(
      [...page.root.querySelectorAll("button")].map(({ textContent }) => textContent),
    ).not.toContain("Save As");
    expect(formProblem(page.root)).toBeNull();
    expect(page.startButton().disabled).toBe(false);
  });

  it("disables Start while the ordered-step form fails ordered-steps-input/v1's check, and enables it again once it passes", async () => {
    const page = await mountCombinations([orderedStepsEntry({ soniox: true, cerebras: true })]);
    const startable = () => page.startButton().disabled === false;

    expect(startable()).toBe(true);

    // A step ID another step has.
    await typeInto(stepField(page.root, 2, "id"), "opening");
    expect([startable(), formProblem(page.root)]).toEqual([
      false,
      "Step 2's ID is already another step's: each step needs its own.",
    ]);
    await typeInto(stepField(page.root, 2, "id"), "recent_use");
    expect([startable(), formProblem(page.root)]).toEqual([true, null]);

    // The closing's own label.
    await typeInto(stepField(page.root, 1, "id"), "closing");
    expect([startable(), formProblem(page.root)]).toEqual([
      false,
      "Step 1 cannot take the ID closing, which names the closing.",
    ]);
    await typeInto(stepField(page.root, 1, "id"), "opening");
    expect(startable()).toBe(true);

    // Steps of more than one turn with no step complete description, theirs or the flow's.
    await page.fill("#ordered-steps-step-complete", " ");
    expect([startable(), formProblem(page.root)]).toEqual([
      false,
      "Step 2 may take more than one turn: it needs a step complete description, its own or the flow's.",
    ]);
    await typeInto(stepField(page.root, 2, "step-complete"), "Recent use told.");
    await typeInto(stepField(page.root, 3, "step-complete"), "Friction told.");
    expect(startable()).toBe(false);
    // The last step, unbounded, still needs one.
    await runInAct(() => stepField(page.root, 4, "unbounded").click());
    expect(stepField(page.root, 4, "max-turns").disabled).toBe(true);
    expect(formProblem(page.root)).toBe(
      "Step 4 may take more than one turn: it needs a step complete description, its own or the flow's.",
    );
    await typeInto(stepField(page.root, 4, "step-complete"), "Value told.");
    expect([startable(), formProblem(page.root)]).toEqual([true, null]);

    // Max turns that are no whole number of 1 or more.
    await typeInto(stepField(page.root, 1, "max-turns"), "0");
    expect([startable(), formProblem(page.root)]).toEqual([
      false,
      "Step 1's max turns must be a whole number of 1 or more, or unbounded.",
    ]);
    await typeInto(stepField(page.root, 1, "max-turns"), "1");
    expect(startable()).toBe(true);

    // No step at all, then a blank one, which needs its ID and instructions.
    for (const place of [4, 3, 2, 1])
      await runInAct(() => labelledButton(page.root, `Remove step ${place}`).click());
    expect([startable(), formProblem(page.root)]).toEqual([false, "Add at least one step."]);
    await runInAct(() => buttonNamed(page.root, "Add step").click());
    expect([startable(), formProblem(page.root)]).toEqual([false, "Step 1 needs an ID."]);
    await typeInto(stepField(page.root, 1, "id"), "only");
    expect([startable(), formProblem(page.root)]).toEqual([false, "Step 1 needs instructions."]);
    await typeInto(stepField(page.root, 1, "instructions"), "Ask one question.");
    expect([startable(), formProblem(page.root)]).toEqual([true, null]);

    // An invalid closing cap; blank, Runtime's 45 s.
    await page.fill('[data-testid="maximum-closing-duration"]', "0");
    expect(startable()).toBe(false);
    await page.fill('[data-testid="maximum-closing-duration"]', "");
    expect(startable()).toBe(true);
  });

  it("edits, adds, moves and removes steps, starts with exactly the input the form makes and no saved prompt, and shows the live step", async () => {
    const page = await mountCombinations([orderedStepsEntry({ soniox: true, cerebras: true })]);

    await page.fill("#ordered-steps-instructions", "");
    await page.fill("#ordered-steps-wants-to-stop", "");
    await page.fill("#live-farewell", "Goodbye.");
    await page.fill('[data-testid="maximum-closing-duration"]', "20");
    await runInAct(() => labelledButton(page.root, "Move step 4 up").click());
    await runInAct(() => labelledButton(page.root, "Move step 1 down").click());
    await runInAct(() => labelledButton(page.root, "Remove step 4").click());
    await runInAct(() => buttonNamed(page.root, "Add step").click());
    await typeInto(stepField(page.root, 4, "id"), "wrap_up");
    await typeInto(stepField(page.root, 4, "instructions"), "Ask if they want to add anything.");
    await typeInto(stepField(page.root, 4, "wants-to-stop"), "Has nothing to add.");
    expect(shownSteps(page.root)).toEqual([
      { id: "recent_use", maxTurns: "2" },
      { id: "opening", maxTurns: "1" },
      { id: "value", maxTurns: "2" },
      { id: "wrap_up", maxTurns: "1" },
    ]);
    // The first and last steps cannot move further.
    expect(
      [
        labelledButton(page.root, "Move step 1 up"),
        labelledButton(page.root, "Move step 4 down"),
      ].map(({ disabled }) => disabled),
    ).toEqual([true, true]);

    await page.start();
    const [request] = page.wsMedia.startRequests;

    expect(request?.agentInput).toEqual({
      contract: "ordered-steps-input/v1",
      durationMs: 300_000,
      farewell: "Goodbye.",
      maximumClosingDurationMs: 20_000,
      stepCompleteDescription: orderedStepsStarterTexts.stepCompleteDescription,
      steps: [
        { id: "recent_use", instructions: orderedStepsStarterTexts.steps.recentUse, maxTurns: 2 },
        { id: "opening", instructions: orderedStepsStarterTexts.steps.opening, maxTurns: 1 },
        { id: "value", instructions: orderedStepsStarterTexts.steps.value, maxTurns: 2 },
        {
          id: "wrap_up",
          instructions: "Ask if they want to add anything.",
          maxTurns: 1,
          wantsToStopDescription: "Has nothing to add.",
        },
      ],
    });
    expect(request?.runtimeConfig).toMatchObject({
      maxDurationMs: 300_000,
      maximumClosingDurationMs: 20_000,
    });
    expect(request).not.toHaveProperty("promptProvenance");
    // The form is locked while the Run is live.
    expect(textField(page.root, "#ordered-steps-instructions").disabled).toBe(true);
    expect(stepField(page.root, 1, "id").disabled).toBe(true);

    // The live step, as Runtime's Conversation state names it.
    await runInAct(() =>
      page.wsMedia.emitStatus({
        phase: "live",
        label: "Live",
        detail: "",
        conversation: { phase: "live", step: "opening", deadlineAt: null },
      }),
    );
    expect(
      requiredElement(page.root, '[data-testid="conversation-state"]', HTMLElement).textContent,
    ).toBe("opening");
  });

  it("switches both ways between Provider-led · Cascade and Ordered steps · Cascade, each starting with exactly its own input, settings and farewell", async () => {
    const providerLedCascade = cascadeEntry({ soniox: true, cerebras: true, openai: true });
    const orderedStepsCascade = orderedStepsEntry({ soniox: true, cerebras: true, openai: true });
    const page = await mountCombinations([providerLedCascade, orderedStepsCascade]);
    const anyFunction = readVitestAsymmetricMatcher(expect.any(Function));
    const anySignal = readVitestAsymmetricMatcher(expect.any(AbortSignal));
    const ended = () =>
      runInAct(() =>
        page.wsMedia.emitStatus({
          phase: "ended",
          label: "Ended",
          detail: "Done.",
          endStatus: "ended",
        }),
      );

    // Provider-led · Cascade, selected first: three pickers, no farewell, and a reasoning effort of
    // its own.
    expect(settingShown(page.root, "conversationSelection")).toBe("Provider-led · Cascade");
    expect(page.settingNames()).not.toContain("cascadeDecisionModelProvider");
    expect(textField(page.root, "#live-farewell").value).toBe("");
    await chooseSetting(page.root, "cascadeReasoningEffort", "medium");

    // Ordered steps · Cascade: its own settings, the starter's farewell and an OpenAI decision.
    await page.choose("ordered-steps-cascade");
    expect(settingShown(page.root, "cascadeReasoningEffort")).toBe("none");
    expect(textField(page.root, "#live-farewell").value).toBe(orderedStepsStarterTexts.farewell);
    await chooseSetting(page.root, "cascadeDecisionModelProvider", "openai");
    expect(page.root.querySelector(".run-settings")?.textContent).toContain(
      "openai/gpt-5.4-mini-2026-03-17",
    );
    await page.start();
    expect(page.wsMedia.startRequests[0]).toEqual({
      signal: anySignal,
      runtimeConfig: {
        selection: orderedStepsCascade.selection,
        maxDurationMs: 300_000,
        interruption: "not_allowed",
        language: "en",
        executionSettings: {
          ...recommendedCascadeSettings,
          decisionModel: {
            provider: "openai",
            model: "gpt-5.4-mini-2026-03-17",
            reasoningEffort: "none",
          },
        },
      },
      agentInput: starterInput,
      onRunAllocated: anyFunction,
      onStatus: anyFunction,
    });
    await ended();

    // Back on Provider-led · Cascade: its reasoning effort kept, no farewell, no decision model.
    await page.choose("provider-led-cascade");
    expect(settingShown(page.root, "cascadeReasoningEffort")).toBe("medium");
    expect(textField(page.root, "#live-farewell").value).toBe("");
    await page.start();
    expect(page.wsMedia.startRequests[1]).toEqual({
      signal: anySignal,
      runtimeConfig: {
        selection: providerLedCascade.selection,
        maxDurationMs: 300_000,
        maximumClosingDurationMs: 45_000,
        interruption: "not_allowed",
        language: "en",
        executionSettings: {
          ...recommendedCascadeSettings,
          languageModel: { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "medium" },
        },
      },
      agentInput: {
        contract: "provider-led-input/v1",
        instructions: "Sample prompt",
        finishToolDescription: defaultFinishToolDescription,
        durationMs: 300_000,
        maximumClosingDurationMs: 45_000,
      },
      promptProvenance: createInterviewPromptProvenance({
        promptId: "sample-prompt",
        content: "Sample prompt",
      }),
      onRunAllocated: anyFunction,
      onStatus: anyFunction,
    });
    await ended();

    // A farewell typed for Provider-led · Cascade stays its own, and Ordered steps keeps its
    // decision model and farewell.
    await page.fill("#live-farewell", "Bye.");
    await page.choose("ordered-steps-cascade");
    expect(settingShown(page.root, "cascadeDecisionModelProvider")).toBe("OpenAI");
    expect(textField(page.root, "#live-farewell").value).toBe(orderedStepsStarterTexts.farewell);
    await page.choose("provider-led-cascade");
    expect(textField(page.root, "#live-farewell").value).toBe("Bye.");
    await page.start();
    expect(page.wsMedia.startRequests[2]?.agentInput).toMatchObject({
      contract: "provider-led-input/v1",
      farewell: "Bye.",
      finishToolDescription: defaultFarewellFinishToolDescription,
    });
    // Its three parts' settings alone.
    expect(
      Object.keys(page.wsMedia.startRequests[2]?.runtimeConfig.executionSettings ?? {}),
    ).toEqual(["speechInput", "languageModel", "speechOutput"]);
  });

  it("offers TypeSafe Jev's threshold in the Decision model picker when the catalog advertises it, and names the key each chosen part lacks", async () => {
    const page = await mountCombinations([
      orderedStepsEntry({ soniox: false, cerebras: false }, typesafeJev(false)),
    ]);
    const missingParts = () =>
      [...page.root.querySelectorAll<HTMLElement>('[data-testid="lab-missing-keys"] li')].map(
        (part) => part.textContent,
      );

    // Without its keys: the key of each part's chosen provider, the decision model's included.
    expect(missingParts()).toEqual([
      "speechInput: SONIOX_API_KEY",
      "languageModel: CEREBRAS_API_KEY",
      "decisionModel: CEREBRAS_API_KEY",
      "speechOutput: SONIOX_API_KEY",
    ]);
    expect(
      (await settingOptions(page.root, "cascadeDecisionModelProvider")).map(({ label }) => label),
    ).toEqual(["Cerebras", "OpenAI", "TypeSafe Jev"]);
    await chooseSetting(page.root, "cascadeDecisionModelProvider", "typesafe");
    expect(missingParts()).toContain("decisionModel: TYPESAFE_API_KEY");
    const threshold = () => textField(page.root, "#cascade-decision-threshold");
    expect(threshold().value).toBe("0.5");
    expect(page.startButton().disabled).toBe(true);
  });

  it("keeps the provider-led fields edited before Runtime's catalog arrives for the combination it then selects", async () => {
    const root = createPageRoot();
    const catalog = createGate();
    const { runtime, startRequests } = createControllableLabRealtimeClient();
    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
      labConversationStore: {
        async list() {
          await catalog.promise;

          return { selections: [providerLed] };
        },
      },
    });
    await typeInto(textField(root, "#live-farewell"), "Goodbye.");
    await runInAct(() => catalog.open());
    await flushPromises();

    expect(settingShown(root, "conversationSelection")).toBe("provider-led · realtime");
    expect(textField(root, "#live-farewell").value).toBe("Goodbye.");
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();
    expect(startRequests[0]?.runtimeConfig).toMatchObject({
      farewell: "Goodbye.",
      finishToolDescription: defaultFarewellFinishToolDescription,
    });
  });

  it("starts ordered steps on TypeSafe Jev with the threshold set, which must lie from 0 to 1", async () => {
    const entry = orderedStepsEntry({ soniox: true, cerebras: true }, typesafeJev(true));
    const page = await mountCombinations([entry]);
    const threshold = () => textField(page.root, "#cascade-decision-threshold");

    await chooseSetting(page.root, "cascadeDecisionModelProvider", "typesafe");
    expect(page.root.querySelector('[data-testid="lab-missing-keys"]')).toBeNull();
    expect(page.root.querySelector(".run-settings")?.textContent).toContain("typesafe/jev-latest");
    for (const invalid of ["1.2", "-0.1", ""]) {
      await page.fill("#cascade-decision-threshold", invalid);
      expect([page.startButton().disabled, threshold().getAttribute("aria-invalid")]).toEqual([
        true,
        "true",
      ]);
      expect(page.root.querySelector('[role="alert"]')?.textContent).toBe(
        "Enter a number from 0 to 1.",
      );
    }
    await page.fill("#cascade-decision-threshold", "0.7");
    expect(page.startButton().disabled).toBe(false);
    await page.start();
    expect(page.wsMedia.startRequests[0]?.runtimeConfig.executionSettings).toEqual({
      ...recommendedCascadeSettings,
      decisionModel: { provider: "typesafe", model: "jev-latest", threshold: 0.7 },
    });
  });

  it("reads TypeSafe Jev as Runtime's catalog lists it: its option, its key, its threshold from 0 to 1 and its recommended settings at Start", async () => {
    // Runtime's own entry (`catalogEntries.ts`), its three decision models untouched.
    const withoutKey = await mountCombinations([
      orderedStepsCascadeEntry({ soniox: true, cerebras: true }),
    ]);

    expect(
      (await settingOptions(withoutKey.root, "cascadeDecisionModelProvider")).map(
        ({ label }) => label,
      ),
    ).toEqual(["Cerebras", "OpenAI", "TypeSafe Jev"]);
    await chooseSetting(withoutKey.root, "cascadeDecisionModelProvider", "typesafe");
    expect(
      [...withoutKey.root.querySelectorAll<HTMLElement>('[data-testid="lab-missing-keys"] li')].map(
        (part) => part.textContent,
      ),
    ).toEqual(["decisionModel: TYPESAFE_API_KEY"]);
    expect(withoutKey.startButton().disabled).toBe(true);

    const page = await mountCombinations([
      orderedStepsCascadeEntry({ soniox: true, cerebras: true, typesafe: true }),
    ]);
    const threshold = () => textField(page.root, "#cascade-decision-threshold");

    // With its key, Cerebras, the first provider held, stays chosen, and takes no threshold.
    expect(settingShown(page.root, "cascadeDecisionModelProvider")).toBe("Cerebras");
    expect(page.root.querySelector("#cascade-decision-threshold")).toBeNull();
    await chooseSetting(page.root, "cascadeDecisionModelProvider", "typesafe");
    expect([
      threshold().value,
      threshold().getAttribute("min"),
      threshold().getAttribute("max"),
    ]).toEqual(["0.5", "0", "1"]);
    await page.start();
    expect(page.wsMedia.startRequests[0]?.runtimeConfig.executionSettings).toEqual({
      ...recommendedCascadeSettings,
      decisionModel: { provider: "typesafe", model: "jev-latest", threshold: 0.5 },
    });
  });
});

describe("Interview Lab runtime behavior contract", () => {
  /** Presses Start, as a participant does, and lets the Start reach the client. */
  async function pressStart(root: HTMLElement): Promise<void> {
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();
  }

  /** Presses End Interview, as a participant does, and lets its reply settle. */
  async function pressEnd(root: HTMLElement): Promise<void> {
    await runInAct(() =>
      requiredElement(root, '[data-testid="lab-finish-interview"]', HTMLButtonElement).click(),
    );
    await flushPromises();
  }

  function runtimePhase(root: HTMLElement): string | null {
    return requiredElement(root, '[data-testid="lab-interview"]', HTMLElement).getAttribute(
      "data-runtime-phase",
    );
  }

  it("uses accepted state deadlines without resetting a shared timer or ending locally at zero", async () => {
    const root = createPageRoot();
    const { runtime, emitStatus } = createControllableLabRealtimeClient();
    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await pressStart(root);
    vi.useFakeTimers();
    vi.setSystemTime(100_000);

    const publish = async (step: string | null, deadlineAt: number | null) =>
      runInAct(() =>
        emitStatus({
          phase: "live",
          label: "Live",
          detail: "",
          conversation:
            step === null
              ? { phase: "closing", farewell: true, deadlineAt }
              : { phase: "live", step, deadlineAt },
        }),
      );

    const countdown = () =>
      requiredElement(root, '[data-testid="interview-countdown"]', HTMLElement).textContent;

    await publish("step-1", 160_000);
    expect(countdown()).toBe("60 seconds remaining");
    await runInAct(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    await publish("step-2", 160_000);
    expect(countdown()).toBe("50 seconds remaining");
    await publish("untimed", null);
    expect(root.querySelector('[data-testid="interview-countdown"]')).toBeNull();
    await publish(null, 155_000);
    expect(countdown()).toBe("45 seconds remaining");
    await runInAct(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(countdown()).toBe("0 seconds remaining");
    const shown = requiredElement(root, '[data-testid="conversation-state"]', HTMLElement);
    expect({ text: shown.textContent, farewell: shown.getAttribute("data-farewell") }).toEqual({
      text: "closing",
      farewell: "true",
    });
    expect(
      requiredElement(root, '[data-testid="lab-finish-interview"]', HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("does not mark the Lab Interview live until the runtime reports live", async () => {
    const root = createPageRoot();
    const { emitStatus, runtime } = createDeferredLiveLabRealtimeClient();

    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await pressStart(root);

    const statusLabel = () => requiredElement(root, ".live-status-label", HTMLElement).textContent;
    expect(statusLabel()).toBe("Starting");
    expect(
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).disabled,
    ).toBe(true);

    await runInAct(() => {
      emitStatus({
        phase: "live",
        label: "Live",
        detail: "The Interview is live.",
      });
    });

    expect(statusLabel()).toBe("Live");
  });

  it("persists an asynchronous setup failure after explicit start as runtime failed", async () => {
    const root = createPageRoot();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_010_000);
    const labRuns = createFakeLabRunStore();
    const { emitStatus, runtime } = createDeferredLiveLabRealtimeClient();

    await mountLab({
      appRoot: root,
      labRunStore: labRuns,
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await pressStart(root);

    await runInAct(() => {
      emitStatus({
        phase: "failed",
        label: "Could Not Start Interview",
        detail: "The Interview did not reach a usable live state.",
        failureKind: "setup",
        errorText: "Provider/signaling failed: sideband could not attach.",
      });
    });
    await flushPromises();

    expect(labRuns.setupFailureEnds).toEqual([
      { runId: "lab-interview", endedAt: 1_700_000_010_000 },
    ]);
    expect(root.textContent).toContain("Could Not Start Interview");
  });

  it.each(["runtime", "ending"] as const)(
    "does not use setup-failure persistence for a post-setup %s failure",
    async (failureKind) => {
      const root = createPageRoot();
      const labRuns = createFakeLabRunStore();
      const { emitStatus, runtime } = createDeferredLiveLabRealtimeClient();

      await mountLab({
        appRoot: root,
        labRunStore: labRuns,
        labRealtimeClient: runtime,
        liveInterviewPrompts: createLabPromptOptions(),
      });
      await pressStart(root);

      const phases: readonly LabInterviewStatus[] = [
        { phase: "live", label: "Live", detail: "The Interview is live." },
        ...(failureKind === "ending"
          ? [
              {
                phase: "ending",
                label: "Ending Interview",
                detail: "Lab is finalizing the Interview.",
              } as const,
            ]
          : []),
        {
          phase: "failed",
          label: "Interview Failed",
          detail: "The Runtime failed after setup.",
          failureKind,
        },
      ];

      for (const status of phases) await runInAct(() => emitStatus(status));
      await flushPromises();

      expect(runtimePhase(root)).toBe("failed");
      expect(labRuns.setupFailureEnds).toEqual([]);
    },
  );

  it("does not start participation after the page is unmounted during cancellation", async () => {
    const root = createPageRoot();
    const first = createDeferredLiveLabRealtimeClient();

    const dependencies = {
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      liveInterviewPrompts: createLabPromptOptions(),
    };

    const firstLab = await mountLab({ ...dependencies, labRealtimeClient: first.runtime });
    const replacement = createDeferredLiveLabRealtimeClient();
    await runInAct(() => {
      requiredElement(root, '[data-testid="lab-start-interview"]', HTMLButtonElement).click();
      firstLab.unmount();
    });
    await mountLab({ ...dependencies, labRealtimeClient: replacement.runtime });
    await flushPromises();
    expect(first.startRequests).toEqual([]);
    expect(runtimePhase(root)).toBe("setup");
  });

  it("ignores an old setup failure after its storage reply arrives in a replacement page", async () => {
    const root = createPageRoot();
    const storageReply = createGate();
    const labRuns = createFakeLabRunStore({ setupFailureReply: storageReply.promise });

    const firstLab = await mountLab({
      appRoot: root,
      labRunStore: labRuns,
      liveInterviewPrompts: createLabPromptOptions(),
      labRealtimeClient: {
        async start(request) {
          request.onRunAllocated?.({ runId: "lab-interview", startedAt: 1_700_000_000_000 });

          throw new Error("lost Start reply");
        },
      },
    });
    await pressStart(root);
    expect(labRuns.setupFailureEnds).toHaveLength(1);
    await unmountLab(firstLab);

    const replacement = createDeferredLiveLabRealtimeClient();
    await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      liveInterviewPrompts: createLabPromptOptions(),
      labRealtimeClient: replacement.runtime,
    });
    await pressStart(root);
    await runInAct(() =>
      replacement.emitStatus({ phase: "live", label: "Live", detail: "The Interview is live." }),
    );
    await runInAct(() => storageReply.open());
    await flushPromises();
    expect(runtimePhase(root)).toBe("live");
    await pressEnd(root);
    expect(runtimePhase(root)).toBe("ended");
  });

  it.each(["resolved", "rejected"] as const)(
    "ignores an old %s End reply after the Lab page is unmounted",
    async (disposition) => {
      const root = createPageRoot();
      const first = createDeferredLiveLabRealtimeClient();
      const ending = createGate();

      const delayedRuntime: LabRealtimeClient = {
        async start(request) {
          const session = await first.runtime.start(request);
          const complete = session.complete.bind(session);
          session.complete = async (reason) => {
            await ending.promise;

            if (disposition === "rejected") throw new Error("lost End reply");

            return complete(reason);
          };

          return session;
        },
      };

      const dependencies = {
        appRoot: root,
        labRunStore: createFakeLabRunStore(),
        liveInterviewPrompts: createLabPromptOptions(),
      };

      const firstLab = await mountLab({ ...dependencies, labRealtimeClient: delayedRuntime });
      await pressStart(root);
      await runInAct(() =>
        first.emitStatus({ phase: "live", label: "Live", detail: "The Interview is live." }),
      );
      await runInAct(() =>
        requiredElement(root, '[data-testid="lab-finish-interview"]', HTMLButtonElement).click(),
      );
      await unmountLab(firstLab);

      const replacement = createDeferredLiveLabRealtimeClient();
      await mountLab({ ...dependencies, labRealtimeClient: replacement.runtime });
      await pressStart(root);
      await runInAct(() =>
        replacement.emitStatus({ phase: "live", label: "Live", detail: "The Interview is live." }),
      );
      await runInAct(() => ending.open());
      await flushPromises();
      expect(runtimePhase(root)).toBe("live");
      await pressEnd(root);
      expect(runtimePhase(root)).toBe("ended");
    },
  );

  it("cancels the live session and stops listening to it when the page is unmounted", async () => {
    const root = createPageRoot();
    const first = createDeferredLiveLabRealtimeClient();

    const firstLab = await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: first.runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await pressStart(root);
    await runInAct(() =>
      first.emitStatus({ phase: "live", label: "Live", detail: "The Interview is live." }),
    );
    await unmountLab(firstLab);

    expect(first.cancelReasons).toEqual(["Lab view closed."]);
    expect(root.childElementCount).toBe(0);
    // A status the old session still reports reaches no page.
    await runInAct(() =>
      first.emitStatus({ phase: "ended", label: "Ended", detail: "Done.", endStatus: "ended" }),
    );
    expect(root.childElementCount).toBe(0);
  });

  it("ignores the prompts and catalog that arrive after the page is unmounted", async () => {
    const root = createPageRoot();
    const replies = createGate();

    const lab = await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: null,
      labPromptStore: {
        ...createFakeLabPromptStore(null),
        async listLabPrompts() {
          await replies.promise;

          return createLabPromptOptions();
        },
      },
      labConversationStore: {
        async list() {
          await replies.promise;

          return labConversationStore.list();
        },
      },
    });
    await unmountLab(lab);
    await runInAct(() => replies.open());
    await flushPromises();

    expect(root.childElementCount).toBe(0);
  });

  it("aborts a pending Start when the page is unmounted", async () => {
    const root = createPageRoot();
    const pending = createPendingStartLabRealtimeClient();

    const lab = await mountLab({
      appRoot: root,
      labRunStore: createFakeLabRunStore(),
      labRealtimeClient: pending.runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await pressStart(root);

    const [start] = pending.startRequests;
    expect(start?.signal?.aborted).toBe(false);
    await unmountLab(lab);
    expect(start?.signal?.aborted).toBe(true);
  });

  it("opens Transcript review after manual stop completes with transcript evidence", async () => {
    const root = createPageRoot();
    const interview = { ...createReadableTranscriptInterview(), runId: "lab-interview" };
    const labRuns = createFakeLabRunStore();

    const { emitStatus, runtime } = createDeferredLiveLabRealtimeClient({
      completeTurnCount: 1,
    });

    await mountLab({
      appRoot: root,
      labRunStore: labRuns,
      labRealtimeClient: runtime,
      liveInterviewPrompts: createLabPromptOptions(),
    });
    await pressStart(root);
    await runInAct(() => {
      emitStatus({
        phase: "live",
        label: "Live",
        detail: "The Interview is live.",
      });
    });
    // Lab stores the Run's Transcript as the interview ends.
    labRuns.runs.push(interview);
    await pressEnd(root);

    expect(
      requiredElement(root, '[data-testid="lab-transcripts-tab"]', HTMLButtonElement).getAttribute(
        "aria-selected",
      ),
    ).toBe("true");
    expect(root.textContent).toContain("It worked.");
    expect(labRuns.listAnswers).toEqual([[], [interview]]);
    // Voice verification reads the saved Run after the view leaves Live Interview.
    expect(
      requiredElement(root, '[data-testid="lab-interview"]', HTMLElement).getAttribute(
        "data-live-run-id",
      ),
    ).toBe("lab-interview");
  });
});

function createLabPromptOptions(): LabPromptOption[] {
  return [
    createLabPromptOption("sample-prompt", "sample-prompt.md", "Sample prompt"),
    createLabPromptOption("short-form", "short-form.md", "Short-form prompt"),
  ];
}

function createLabPromptOptionsWithSecondFileFirst(): LabPromptOption[] {
  return [
    createLabPromptOption("second-prompt", "second-prompt.md", "Second prompt"),
    createLabPromptOption("short-form", "short-form.md", "Short-form prompt"),
  ];
}

function createLabPromptOption(id: string, fileName: string, content: string): LabPromptOption {
  return {
    id,
    fileName,
    content,
    provenance: createInterviewPromptProvenance({
      promptId: id,
      content,
    }),
  };
}

function createReadableTranscriptInterview(): LabRunDetail {
  return {
    runId: "transcript-run",
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_010_000,
    outcome: "ended",
    endReason: "participant_stopped",
    transcriptTurnCount: 1,
    transcript: {
      turns: [
        {
          role: "participant",
          text: "It worked.",
        },
      ],
    },
  };
}

async function flushPromises(): Promise<void> {
  await runInAct(() => undefined);
}

function createDelayedTranscriptReads() {
  const runA: LabRunDetail = {
    ...createReadableTranscriptInterview(),
    runId: "run-a",
    transcript: { turns: [{ role: "participant", text: "Transcript from run A." }] },
  };

  const runB: LabRunDetail = {
    ...createReadableTranscriptInterview(),
    runId: "run-b",
    transcript: { turns: [{ role: "participant", text: "Transcript from run B." }] },
  };

  const list = [runA, runB].map(({ runId, startedAt, transcriptTurnCount }) => ({
    runId,
    startedAt,
    transcriptTurnCount,
  }));

  let delayList = false;
  let delayDetails = false;

  let resolveList: (response: Response) => void = () => {
    throw new Error("Expected the Transcript list request to be pending.");
  };

  let resolveFirst: (response: Response) => void = () => {
    throw new Error("Expected the first Transcript request to be pending.");
  };

  let resolveSecond: (response: Response) => void = () => {
    throw new Error("Expected the second Transcript request to be pending.");
  };

  const store = createWorkerLabRunStore("https://lab.example", {
    fetchImpl: async (input) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;

      if (path === "/_api/runs") {
        if (!delayList) return Response.json(list);

        return await new Promise<Response>((resolve) => {
          resolveList = resolve;
        });
      }

      if (path === "/_api/runs/run-a") {
        if (!delayDetails) return Response.json(runA);

        return await new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }

      if (path === "/_api/runs/run-b") {
        return await new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        });
      }

      throw new Error(`Unexpected Lab request: ${path}`);
    },
  });

  return {
    store,
    delayList() {
      delayList = true;
    },
    delayDetails() {
      delayDetails = true;
    },
    settleList() {
      resolveList(Response.json(list));
    },
    settleFirst(result: "success" | "failure") {
      resolveFirst(
        result === "success"
          ? Response.json(runA)
          : Response.json({ error: "Run A is unavailable." }, { status: 503 }),
      );
    },
    settleSecond() {
      resolveSecond(Response.json(runB));
    },
  };
}

/**
 * Lab's stored Runs, in memory: the store's port as the Lab Worker serves it. A test adds a Run
 * to `runs` when Lab would have stored it, and reads what the page asked for.
 */
function createFakeLabRunStore(
  options: Readonly<{
    runs?: readonly LabRunDetail[];
    /** Settles the store's reply to a setup failure; at once without it. */
    setupFailureReply?: Promise<void>;
  }> = {},
) {
  const runs = [...(options.runs ?? [])];
  const listAnswers: (readonly LabRunDetail[])[] = [];
  const setupFailureEnds: { runId: string; endedAt: number }[] = [];

  const store = {
    async recordSetupFailureEnd(request) {
      setupFailureEnds.push(request);
      await options.setupFailureReply;
    },
    async listLabRuns() {
      const answer = [...runs];
      listAnswers.push(answer);

      return answer;
    },
    async getLabRun(runId) {
      return runs.find((run) => run.runId === runId) ?? null;
    },
  } satisfies LabRunStore;

  return { ...store, runs, listAnswers, setupFailureEnds };
}

/**
 * Lab's saved prompts, in memory: the store's port as the Lab Worker serves it, which keeps what
 * the page saved. Without prompts, its list read fails.
 */
function createFakeLabPromptStore(prompts: readonly LabPromptOption[] | null) {
  const saved = [...(prompts ?? [])];
  const created: { name: string; content: string }[] = [];
  const updated: { id: string; content: string }[] = [];

  const store = {
    async listLabPrompts() {
      if (prompts === null) throw new Error("database unavailable");

      return [...saved];
    },
    async createLabPrompt(name, content) {
      created.push({ name, content });
      const prompt = createLabPromptOption(`saved-${created.length}`, name, content);
      saved.push(prompt);

      return prompt;
    },
    async updateLabPrompt(id, content) {
      updated.push({ id, content });
      const index = saved.findIndex((prompt) => prompt.id === id);
      const fileName = saved[index]?.fileName;

      if (fileName === undefined) throw new Error("lab_prompt_not_found");
      const prompt = createLabPromptOption(id, fileName, content);
      saved[index] = prompt;

      return prompt;
    },
  } satisfies LabPromptStore;

  return { ...store, created, updated };
}

/** A promise a test settles when it chooses: `open` resolves it. */
function createGate() {
  let open = () => {};

  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });

  return { promise, open: () => open() };
}

/** A Realtime client whose Start never settles, which keeps each Start it was given. */
function createPendingStartLabRealtimeClient() {
  const startRequests: LabRealtimeClientStartRequest[] = [];

  const runtime: LabRealtimeClient = {
    start(request) {
      startRequests.push(request);

      return new Promise<never>(() => {});
    },
  };

  return { runtime, startRequests };
}

/** A run setting's trigger, the control a participant clicks to open its options. */
function settingTrigger(root: HTMLElement, name: string): HTMLButtonElement {
  return requiredElement(root, `[data-lab-run-setting="${name}"]`, HTMLButtonElement);
}

/** What a run setting shows as chosen: its chosen option's label. */
function settingShown(root: HTMLElement, name: string): string {
  return settingTrigger(root, name).textContent;
}

/** Opens a run setting's options, as a click on its trigger does. */
async function openSetting(root: HTMLElement, name: string): Promise<void> {
  await runInAct(() => settingTrigger(root, name).click());
}

/** Chooses one of a run setting's options, as a participant clicks the setting, then the option. */
async function chooseSetting(root: HTMLElement, name: string, value: string): Promise<void> {
  await openSetting(root, name);
  await runInAct(() =>
    requiredElement(document.body, `[data-lab-setting-option="${value}"]`, HTMLElement).click(),
  );
}

/** The options a run setting offers, read from its open list, which Escape then closes. */
async function settingOptions(root: HTMLElement, name: string) {
  await openSetting(root, name);

  const options = [...document.querySelectorAll<HTMLElement>("[data-lab-setting-option]")].map(
    (option) => ({
      value: option.dataset["labSettingOption"],
      label: option.textContent,
      disabled: option.hasAttribute("data-disabled"),
    }),
  );

  await runInAct(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(settingTrigger(root, name).getAttribute("aria-expanded")).toBe("false");

  return options;
}

/** Types into a text field, as a participant does. */
async function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;

  await runInAct(() => {
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** The text field `selector` names: an input or a text area. */
function textField(root: ParentNode, selector: string): HTMLInputElement | HTMLTextAreaElement {
  const field = root.querySelector(selector);

  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) return field;

  throw new Error(`Missing ${selector}`);
}

/** The button a participant reads as `name`. */
function buttonNamed(root: ParentNode, name: string): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent === name,
  );

  if (button === undefined) throw new Error(`Missing the ${name} button`);

  return button;
}

function createControllableLabRealtimeClient<
  Config extends LabInterviewConfig = LabRealtimeClientStartRequest["runtimeConfig"],
  AgentInput extends LabOpaqueAgentInput = never,
>() {
  let statusListener: LabInterviewStartRequest<Config, AgentInput>["onStatus"];

  let currentStatus: LabInterviewStatus = {
    phase: "setup",
    label: "Ready",
    detail: "Start a local Interview when you are ready.",
  };

  const startRequests: LabInterviewStartRequest<Config, AgentInput>[] = [];

  const runtime: LabInterviewClient<Config, AgentInput> = {
    async start(request) {
      startRequests.push(request);
      statusListener = request.onStatus;
      request.onRunAllocated?.({
        runId: "lab-interview",
        startedAt: 1_700_000_000_000,
      });
      currentStatus = {
        phase: "live",
        label: "Live",
        detail: "The Interview is live.",
      };
      statusListener?.(currentStatus);

      return {
        handle: {
          runId: "lab-interview",
          startedAt: 1_700_000_000_000,
        },
        getStatus() {
          return currentStatus;
        },
        subscribe() {
          return () => {};
        },
        async complete() {
          currentStatus = {
            phase: "ended",
            label: "Ended",
            detail: "The Interview has ended.",
            endStatus: "ended",
          };

          return {
            runId: "lab-interview",
            endedAt: 1_700_000_030_000,
            endStatus: "ended",
            transcriptEvidence: {
              transcript: {
                turns: [],
              },
              turnCount: 0,
            },
          };
        },
        async cancel(reason = "Cancelled by the test.") {
          currentStatus = {
            phase: "ended",
            label: "Cancelled",
            detail: reason,
            endStatus: "cancelled",
          };

          return {
            runId: "lab-interview",
            endedAt: 1_700_000_030_000,
            endStatus: "cancelled",
            transcriptEvidence: {
              transcript: {
                turns: [],
              },
              turnCount: 0,
            },
            debugText: reason,
          };
        },
        getTranscriptEvidence() {
          return {
            transcript: {
              turns: [],
            },
            turnCount: 0,
          };
        },
      };
    },
  };

  return {
    emitStatus: (status: LabInterviewStatus) => {
      currentStatus = status;
      statusListener?.(status);
    },
    startRequests,
    runtime,
  };
}

function createDeferredLiveLabRealtimeClient(options: { completeTurnCount?: number } = {}) {
  let statusListener: Parameters<LabRealtimeClient["start"]>[0]["onStatus"];

  let currentStatus: LabInterviewStatus = {
    phase: "setup",
    label: "Ready",
    detail: "Start a local Interview when you are ready.",
  };

  const startRequests: LabRealtimeClientStartRequest[] = [];
  const cancelReasons: string[] = [];

  const runtime: LabRealtimeClient = {
    async start(request) {
      startRequests.push(request);
      statusListener = request.onStatus;
      request.onRunAllocated?.({
        runId: "lab-interview",
        startedAt: 1_700_000_000_000,
      });
      currentStatus = {
        phase: "setup",
        label: "Opening Transcript Capture",
        detail: "Lab is attaching Transcript capture to the live Interview.",
      };
      statusListener?.(currentStatus);

      return {
        handle: {
          runId: "lab-interview",
          startedAt: 1_700_000_000_000,
        },
        getStatus() {
          return currentStatus;
        },
        subscribe() {
          return () => {};
        },
        async complete() {
          currentStatus = {
            phase: "ended",
            label: "Ended",
            detail: "The Interview has ended.",
            endStatus: "ended",
          };

          return {
            runId: "lab-interview",
            endedAt: 1_700_000_030_000,
            endStatus: "ended",
            transcriptEvidence: {
              transcript: {
                turns: [],
              },
              turnCount: options.completeTurnCount ?? 0,
            },
          };
        },
        async cancel(reason = "Cancelled by the test.") {
          cancelReasons.push(reason);
          currentStatus = {
            phase: "ended",
            label: "Cancelled",
            detail: reason,
            endStatus: "cancelled",
          };

          return {
            runId: "lab-interview",
            endedAt: 1_700_000_030_000,
            endStatus: "cancelled",
            transcriptEvidence: {
              transcript: {
                turns: [],
              },
              turnCount: 0,
            },
            debugText: reason,
          };
        },
        getTranscriptEvidence() {
          return {
            transcript: {
              turns: [],
            },
            turnCount: options.completeTurnCount ?? 0,
          };
        },
      };
    },
  };

  return {
    emitStatus: (status: LabInterviewStatus) => {
      currentStatus = status;
      statusListener?.(status);
    },
    startRequests,
    cancelReasons,
    runtime,
  };
}

function requiredElement<T extends HTMLElement>(
  root: ParentNode,
  selector: string,
  type: { new (): T },
): T {
  const element = root.querySelector(selector);

  if (!(element instanceof type)) throw new Error(`Missing ${selector}`);

  return element;
}
