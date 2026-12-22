// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { runInAct } from "@/test/domTestSetup";
import type { LabRunStore } from "./data/labRunStore";
import { mountDirectRunner } from "./directRunner";
import type {
  LabConversationState,
  LabInterviewSession,
  LabInterviewStatus,
} from "./interviewClient";
import type { LabWsMediaClient } from "./wsMediaClient/labWsMediaClient";
import { LabStartRefused } from "./wsMediaClient/wsMediaSignaling";

type StartRequest = Parameters<LabWsMediaClient["start"]>[0];

const runId = "lab-direct-run";

const startedAt = 1_700_000_000_000;

/** A Start whose input Lab has no builder for: the runner sends it as it is. */
const directStart = {
  selection: {
    conversation: { id: "example", version: 1 },
    execution: { id: "gemini-live", version: 1 },
  },
  agentInput: { contract: "example-input/v1", steps: [{ id: "welcome", text: "Hello" }] },
  executionSettings: {
    model: "gemini-4-live",
    voice: "Kore",
    endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
    silenceDurationMs: 2_000,
  },
  interruption: "allowed",
  language: "en",
  maxDurationMs: 60_000,
  maximumClosingDurationMs: 20_000,
};

const live = (conversation?: LabConversationState): LabInterviewStatus => ({
  phase: "live",
  label: "Live",
  detail: "The live Interview is connected.",
  ...(conversation === undefined ? {} : { conversation }),
});

/**
 * Lab's `ws-media-v1` client as the runner reaches it: it keeps every Start, allocates the Run,
 * reports it Live and ends it on the participant's Stop, unless a test answers otherwise. The
 * test reports each later status through the Start's listener.
 */
class FakeClient {
  readonly starts: StartRequest[] = [];
  readonly stops: string[] = [];
  answer: (request: StartRequest) => Promise<LabInterviewSession> = async (request) => {
    request.onRunAllocated?.({ runId, startedAt });
    let status = live();
    request.onStatus?.(status);

    return {
      handle: { runId, startedAt },
      getStatus: () => status,
      subscribe: () => () => undefined,
      complete: async (endReason) => {
        this.stops.push(endReason);
        status = { phase: "ended", label: "Thank you", detail: "Done.", endStatus: "ended" };

        return {
          runId,
          endedAt: startedAt + 30_000,
          endStatus: "ended",
          transcriptEvidence: { transcript: { turns: [] }, turnCount: 0 },
        };
      },
      cancel: async () => undefined,
      getTranscriptEvidence: () => ({ transcript: { turns: [] }, turnCount: 0 }),
    };
  };

  readonly client: LabWsMediaClient = {
    start: async (request) => {
      this.starts.push(request);

      return await this.answer(request);
    },
  };

  /** Reports a status for the last Start, as the client does while the Run lasts. */
  report(status: LabInterviewStatus): void {
    this.starts.at(-1)?.onStatus?.(status);
  }
}

/** Lab's Run store as the runner reaches it: it keeps each setup failure's end. */
function fakeRunStore() {
  const setupFailures: string[] = [];
  const store: LabRunStore = {
    recordSetupFailureEnd: async (request) => {
      setupFailures.push(request.runId);
    },
    listLabRuns: async () => [],
    getLabRun: async () => null,
  };

  return { store, setupFailures };
}

const unmounts: (() => void)[] = [];

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  document.body.replaceChildren();
});

function mount() {
  const root = document.createElement("div");
  document.body.append(root);
  const lab = new FakeClient();
  const runs = fakeRunStore();
  const handle = mountDirectRunner({
    appRoot: root,
    labWsMediaClient: lab.client,
    labRunStore: runs.store,
  });
  unmounts.push(handle.unmount);

  const element = <Kind extends Element>(selector: string, kind: abstract new () => Kind) => {
    const found = root.querySelector(selector);

    if (!(found instanceof kind)) throw new Error(`Missing ${selector}`);

    return found;
  };

  const surface = element('[data-testid="lab-interview"]', HTMLElement);
  const startButton = element('[data-testid="lab-start-interview"]', HTMLButtonElement);
  const endButton = element('[data-testid="lab-finish-interview"]', HTMLButtonElement);
  const status = element('[role="status"]', HTMLElement);
  /** Runtime's live Conversation state, which the page shows only while it has one. */
  const conversation = () => root.querySelector<HTMLElement>('[data-testid="conversation-state"]');

  return {
    lab,
    runs,
    surface,
    startButton,
    endButton,
    /** What the page shows of the Run, as a test reads it. */
    shown: () => ({
      phase: surface.dataset["runtimePhase"],
      runId: surface.dataset["liveRunId"],
      status: status.textContent,
      conversation: conversation()?.textContent ?? null,
      farewell: conversation()?.dataset["farewell"],
      startDisabled: startButton.disabled,
      endShown: !endButton.hidden,
    }),
    /** Types the Start JSON and presses Start. */
    start: async (json: string) => {
      element("textarea", HTMLTextAreaElement).value = json;
      await runInAct(() => startButton.click());
    },
  };
}

describe("Lab's direct runner", () => {
  it("starts a Run from the Start JSON: its limits and settings as the client's config, its input pre-built and sent as it is, and no prompt provenance", async () => {
    const page = mount();

    expect(page.shown()).toMatchObject({ phase: "setup", startDisabled: false, endShown: false });
    await page.start(JSON.stringify(directStart));

    expect(page.lab.starts).toHaveLength(1);
    const [request] = page.lab.starts;

    if (request === undefined) throw new Error("The runner sent no Start");
    expect(request).toMatchObject({
      runtimeConfig: {
        selection: directStart.selection,
        executionSettings: directStart.executionSettings,
        interruption: "allowed",
        language: "en",
        maxDurationMs: 60_000,
        maximumClosingDurationMs: 20_000,
      },
      agentInput: directStart.agentInput,
    });
    expect(request).not.toHaveProperty("promptProvenance");
    expect(request.runtimeConfig).not.toHaveProperty("instructions");
  });

  it("shows the Run as Lab's page does: its phase and id, its live Conversation state and the closing's farewell", async () => {
    const page = mount();
    await page.start(JSON.stringify(directStart));

    expect(page.shown()).toMatchObject({
      phase: "live",
      runId,
      conversation: null,
      startDisabled: true,
      endShown: true,
    });
    await runInAct(() =>
      page.lab.report(live({ phase: "live", step: "conversation", deadlineAt: null })),
    );
    expect(page.shown()).toMatchObject({ conversation: "conversation", farewell: undefined });
    await runInAct(() =>
      page.lab.report(live({ phase: "closing", farewell: true, deadlineAt: null })),
    );
    expect(page.shown()).toMatchObject({ conversation: "closing", farewell: "true" });
  });

  it("ends the Run with the participant's Stop on End, and shows it ended", async () => {
    const page = mount();
    await page.start(JSON.stringify(directStart));

    await runInAct(() => page.endButton.click());

    expect(page.lab.stops).toEqual(["participant_stopped"]);
    expect(page.shown()).toMatchObject({
      phase: "ended",
      runId,
      conversation: null,
      startDisabled: false,
      endShown: false,
    });
  });

  it("settles when the Run ends on its own, as at the agent's finish: ended, with no End to press", async () => {
    const page = mount();
    await page.start(JSON.stringify(directStart));

    await runInAct(() =>
      page.lab.report({
        phase: "ended",
        label: "Thank you",
        detail: "The Interview ended and Transcript evidence is ready.",
        endStatus: "ended",
      }),
    );

    expect(page.lab.stops).toEqual([]);
    expect(page.shown()).toMatchObject({
      phase: "ended",
      runId,
      conversation: null,
      startDisabled: false,
      endShown: false,
    });
  });

  it.each([
    ["text that is not JSON", "not json", "Expected a valid JSON string"],
    [
      "a Start without its duration",
      JSON.stringify({ ...directStart, maxDurationMs: undefined }),
      `["maxDurationMs"]`,
    ],
    [
      "a field the Start does not name",
      JSON.stringify({ ...directStart, instructions: "Hello" }),
      `["instructions"]`,
    ],
    [
      "an interruption Runtime does not have",
      JSON.stringify({ ...directStart, interruption: "sometimes" }),
      `["interruption"]`,
    ],
  ])("refuses %s, naming why in its status, without starting", async (_, json, reason) => {
    const page = mount();
    await page.start(json);

    expect(page.lab.starts).toEqual([]);
    expect(page.shown()).toMatchObject({ phase: "failed", startDisabled: false, endShown: false });
    expect(page.shown().status).toContain("Could Not Start Interview");
    expect(page.shown().status).toContain(reason);
  });

  it("reports a Start Runtime refused as Lab's page does, and records the setup failure's end in Lab", async () => {
    const page = mount();
    page.lab.answer = async (request) => {
      request.onRunAllocated?.({ runId, startedAt });
      throw new LabStartRefused("unsupported_language");
    };

    await page.start(JSON.stringify(directStart));

    expect(page.shown()).toMatchObject({ phase: "failed", runId, startDisabled: false });
    expect(page.shown().status).toContain("Runtime refused the Start: unsupported_language.");
    expect(page.runs.setupFailures).toEqual([runId]);
  });
});
