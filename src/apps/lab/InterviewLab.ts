import {
  defaultFarewellFinishToolDescription,
  defaultFinishToolDescription,
} from "./content/presets";
import {
  canStartLabConversation,
  labLanguages,
  labPartProvider,
  labPartProviders,
  type LabChosenProviders,
  type LabConversationOption,
  type LabConversationStore,
} from "./data/conversationCatalog";
import { readProviderSettings, type LabProviderSettings } from "./data/providerSettings";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { createInterviewPromptProvenance } from "./data/interviewPrompt";

import type {
  LabInterviewConfig,
  LabInterruption,
  LabLanguage,
  LabInterviewSession,
  LabInterviewStartRequest,
  LabInterviewStatus,
} from "./interviewClient";
import type { LabRealtimeClient } from "./realtimeClient/labRealtimeClient";
import type { LabRunDetail, LabRunListItem, LabRunStore } from "./data/labRunStore";
import { RUNTIME_WORKER_UNAVAILABLE_MESSAGE } from "./realtimeClient/realtimeSignaling";
import type { LabPromptOption, LabPromptStore } from "./labPrompts";
import { InterviewLabShell } from "./InterviewLabShell";
import { LiveInterviewSurface, type LabMaxDurationPreset } from "./LiveInterviewSurface";
import {
  defaultLabConversationEditor,
  findLabConversationEditor,
  isLabConversationComplete,
  type LabConversationEditor,
  type LabConversationFields,
  type LiveInterviewPromptState,
} from "./conversationEditors";
import {
  applyCascadeLanguage,
  applyCascadeSettingsChange,
  applyGeminiLiveSettingsChange,
  applyRealtimeSettingsChange,
  cascadeChosenProviders,
  cascadeExecutionPanel,
  cascadeExecutionSettings,
  cascadeSettingsReady,
  createCascadeRunSettings,
  createGeminiLiveRunSettings,
  createRealtimeRunSettings,
  geminiLiveExecutionPanel,
  geminiLiveSettingsReady,
  realtimeExecutionPanel,
  realtimeSettingsReady,
  unavailableExecutionPanel,
  type CascadePartSettings,
  type CascadeRunSettings,
  type CascadeSettingsChange,
  type GeminiLiveRunSettings,
  type GeminiLiveSettingsChange,
  type LabExecutionPanel,
  type RealtimeRunSettings,
  type RealtimeSettingsChange,
} from "./executionPanels";
import { TranscriptReviewSurface } from "./TranscriptReviewSurface";
import { isMissingCredentialsRefusal } from "../../../worker/shared/contracts/conversationSelection.ts";
import type { LabWsMediaClient } from "./wsMediaClient/labWsMediaClient";
import { LabStartRefused } from "./wsMediaClient/wsMediaSignaling";

export type InterviewLabSurface = "liveInterview" | "transcripts";

type Surface = InterviewLabSurface;

type SetupFailureInput = Error | string | undefined;

type RuntimeFailureRecorder = {
  current: (() => Promise<void>) | null;
};

type AppState = {
  activeSurface: Surface;
  interviews: LabRunListItem[];
  selectedInterview: LabRunDetail | null;
  selectedInterviewId: string | null;
  isLoadingList: boolean;
  isLoadingInterview: boolean;
  liveRuntimeStatus: LabInterviewStatus;
  liveInterviewId: string | null;
  livePromptOptions: readonly LabPromptOption[];
  selectedPromptId: string | null;
  selectedMaxDurationMs: number;
  /** Whether the next run lets the participant interrupt the interviewer. */
  selectedInterruption: LabInterruption;
  /** The participant's language for the next run: one the selected entry's providers support. */
  selectedLanguage: LabLanguage;
  /** The Realtime panel's values, from Realtime's entry in Runtime's catalog once it is read. */
  realtime: RealtimeRunSettings | null;
  /** The Gemini Live panel's values, from Gemini Live's entry once the catalog is read. */
  geminiLive: GeminiLiveRunSettings | null;
  /** The Cascade panel's values, from its parts' providers in Cascade's entry. */
  cascade: CascadeRunSettings | null;
  livePrompt: LiveInterviewPromptState;
  conversationOptions: readonly LabConversationOption[];
  selectedConversationId: string | null;
  conversationError: string | null;
  finishToolDescription: string;
  /** The closing's farewell; blank means none. */
  farewell: string;
  maximumClosingDurationMs: number;
  errorText: string | null;
};

export type InterviewLabDependencies = {
  appRoot: HTMLElement;
  labRunStore: LabRunStore | null;
  labRealtimeClient: LabRealtimeClient | null;
  /** The client of the executions whose audio travels over `ws-media-v1`: Gemini Live, Cascade. */
  labWsMediaClient?: LabWsMediaClient | null;
  liveInterviewPrompts?: readonly LabPromptOption[];
  labPromptStore?: LabPromptStore | null;
  labConversationStore?: LabConversationStore | null;
};

/** A mounted Lab page. */
export type InterviewLabHandle = Readonly<{
  /**
   * Closes the page: aborts a pending Start, cancels the live session, ignores every reply still
   * pending, and unmounts its React root.
   */
  unmount: () => void;
}>;

const labMaxDurationPresets = [
  { label: "1 minute", value: 1 * 60 * 1000 },
  { label: "3 minutes", value: 3 * 60 * 1000 },
  { label: "5 minutes", value: 5 * 60 * 1000 },
  { label: "8 minutes", value: 8 * 60 * 1000 },
  { label: "15 minutes", value: 15 * 60 * 1000 },
] as const satisfies readonly LabMaxDurationPreset[];

const defaultLabMaxDurationMs = 5 * 60 * 1000;

/** The run's interruption setting; not allowed is Runtime's default. */
const labInterruptionOptions = [
  { label: "Not allowed", value: "not_allowed" },
  { label: "Allowed", value: "allowed" },
] as const satisfies readonly Readonly<{ label: string; value: LabInterruption }>[];

/** The language the page selects first, when the selected entry supports it. */
const preferredLabLanguage = "en";

/** How the page names a language tag: its English name, such as `French` for `fr`. */
const languageNames = new Intl.DisplayNames(["en"], { type: "language" });

function languageLabel(tag: string): string {
  try {
    return languageNames.of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/**
 * The languages the page offers for an entry, as its providers support them: of each part whose
 * provider the page chose, that provider's.
 */
function labLanguageOptions(
  option: LabConversationOption | undefined,
  providers: LabChosenProviders = {},
): readonly Readonly<{ label: string; value: LabLanguage }>[] {
  return option === undefined
    ? []
    : labLanguages(option, providers).map((tag) => ({ label: languageLabel(tag), value: tag }));
}

/**
 * The language for an entry: the one chosen, while the entry's providers support it; else
 * English, or the first they support.
 */
function languageFor(
  option: LabConversationOption | undefined,
  chosen: LabLanguage,
  providers: LabChosenProviders = {},
): LabLanguage {
  const supported = labLanguageOptions(option, providers).map(({ value }) => value);

  if (supported.includes(chosen)) return chosen;

  return supported.includes(preferredLabLanguage) ? preferredLabLanguage : (supported[0] ?? chosen);
}

/**
 * The settings of an execution's model, as the first entry of that execution in the catalog
 * declares them, or none.
 */
function modelSettings(
  options: readonly LabConversationOption[],
  executionId: string,
): LabProviderSettings | null {
  const entry = options.find(({ selection }) => selection.execution.id === executionId);
  const provider = entry === undefined ? undefined : labPartProvider(entry, "model");

  return provider === undefined ? null : readProviderSettings(provider);
}

/**
 * The settings of each provider of Cascade's three parts, as the first Cascade entry in the
 * catalog declares them, those Lab can read; none without a Cascade entry.
 */
function cascadePartSettings(
  options: readonly LabConversationOption[],
): CascadePartSettings | null {
  const entry = options.find(({ selection }) => selection.execution.id === "cascade");

  if (entry === undefined) return null;
  const read = (part: string) =>
    labPartProviders(entry, part).flatMap((declared) => {
      const settings = readProviderSettings(declared);
      const { provider, held, languages } = declared;

      return settings === null
        ? []
        : [{ provider, held, settings, ...(languages === undefined ? {} : { languages }) }];
    });

  return {
    speechInput: read("speechInput"),
    languageModel: read("languageModel"),
    speechOutput: read("speechOutput"),
  };
}

/** The panel values an execution's catalog entry gives, or none when it cannot be read. */
function panelValues<Settings, Values>(
  settings: Settings | null,
  create: (settings: Settings) => Values | null,
): Values | null {
  return settings === null ? null : create(settings);
}

function createInitialAppState(livePromptOptions: readonly LabPromptOption[] = []): AppState {
  const selectedPrompt = livePromptOptions[0] ?? null;

  return {
    activeSurface: "liveInterview",
    interviews: [],
    selectedInterview: null,
    selectedInterviewId: null,
    isLoadingList: false,
    isLoadingInterview: false,
    liveRuntimeStatus: createReadyRuntimeStatus(),
    liveInterviewId: null,
    livePromptOptions,
    selectedPromptId: selectedPrompt?.id ?? null,
    selectedMaxDurationMs: defaultLabMaxDurationMs,
    selectedInterruption: "not_allowed",
    selectedLanguage: preferredLabLanguage,
    realtime: null,
    geminiLive: null,
    cascade: null,
    livePrompt: createLivePromptState(selectedPrompt),
    conversationOptions: [],
    selectedConversationId: null,
    conversationError: null,
    finishToolDescription: defaultFinishToolDescription,
    farewell: "",
    maximumClosingDurationMs: 45_000,
    errorText: null,
  };
}

function createLivePromptState(promptOption: LabPromptOption | null): LiveInterviewPromptState {
  const prompt = promptOption?.content ?? "";

  if (promptOption === null) {
    return {
      status: "unavailable",
      message: "No Lab prompts are available.",
    };
  }

  return {
    status: "ready",
    prompt,
  };
}

function createReadyRuntimeStatus(): LabInterviewStatus {
  return {
    phase: "setup",
    label: "Ready",
    detail: "Start a local Interview when you are ready.",
  };
}

function createSetupFailedRuntimeStatus(error?: SetupFailureInput): LabInterviewStatus {
  const status: LabInterviewStatus = {
    phase: "failed",
    label: "Could Not Start Interview",
    detail: getSetupFailureDetail(error),
    failureKind: "setup",
  };

  const message = error instanceof Error ? error.message : error;

  if (
    message !== undefined &&
    (isMissingCredentialsRefusal(message) || error instanceof LabStartRefused)
  )
    status.startRefusal = message;

  return status;
}

function getSetupFailureDetail(error?: SetupFailureInput): string {
  return isRuntimeWorkerUnavailableText(error)
    ? RUNTIME_WORKER_UNAVAILABLE_MESSAGE
    : "The Interview did not reach a usable live state. Runtime diagnostics are available outside normal Lab review.";
}

/**
 * The page's account of a Start Runtime refused: because it lacks a chosen provider's key, or
 * with the refusal it answered, such as input the selected combination cannot carry.
 */
function describeStartRefusal(refusal: string): string {
  if (!isMissingCredentialsRefusal(refusal)) return `Runtime refused the Start: ${refusal}.`;
  const names = refusal.slice("missing_credentials:".length).split(",").join(", ");

  return `Runtime refused the Start (${refusal}): it lacks ${names}, which the chosen providers need.`;
}

function getFailedRuntimeStatusDetail(status: LabInterviewStatus): string {
  if (status.phase !== "failed") {
    return status.detail;
  }

  if (status.startRefusal !== undefined) return describeStartRefusal(status.startRefusal);

  return status.failureKind === "setup" &&
    (isRuntimeWorkerUnavailableText(status.errorText) ||
      isRuntimeWorkerUnavailableText(status.detail))
    ? RUNTIME_WORKER_UNAVAILABLE_MESSAGE
    : "The Interview did not reach the expected state. Runtime diagnostics are available outside normal Lab review.";
}

function isRuntimeWorkerUnavailableText(value: Error | string | undefined): boolean {
  const text = value instanceof Error ? value.message : typeof value === "string" ? value : "";

  return text.includes(RUNTIME_WORKER_UNAVAILABLE_MESSAGE);
}

function isRuntimeStarting(status: LabInterviewStatus): boolean {
  return status.phase === "setup" && status.label !== "Ready";
}

function getRuntimeStatusClass(status: LabInterviewStatus): string {
  switch (status.phase) {
    case "setup":
      if (status.label === "Ready") return "ready";

      if (status.label === "Microphone Ready") return "microphoneReady";

      return "openingRealtimeCall";
    case "live":
      return "live";
    case "ending":
      return "openingSideband";
    case "ended":
      return status.endStatus === "endedWithWarning" ? "completedWithWarning" : "microphoneReady";
    case "failed":
      return status.failureKind === "ending" ? "completionFailed" : "setupFailed";
  }
}

type LabLiveStatusContent = {
  label: string;
  detail: string;
};

function getLiveStatusContent(status: LabInterviewStatus): LabLiveStatusContent {
  switch (status.phase) {
    case "setup":
      return status.label === "Ready"
        ? {
            label: "Ready",
            detail: "Start a local Interview when you are ready.",
          }
        : {
            label: "Starting",
            detail: "Lab is preparing the interview.",
          };
    case "live":
      return {
        label: "Live",
        detail: "The Interview is live.",
      };
    case "ending":
      return {
        label: "Thank you",
        detail: "Your participation is finished.",
      };
    case "ended":
      return {
        label: status.endStatus === "cancelled" ? "Cancelled" : "Thank you",
        detail:
          status.endStatus === "cancelled"
            ? "The Interview was cancelled."
            : "Your participation is finished.",
      };
    case "failed":
      return {
        label:
          status.failureKind === "ending" ? "Could Not End Interview" : "Could Not Start Interview",
        detail: getFailedRuntimeStatusDetail(status),
      };
  }
}

function toLabRuntimeStatus(status: LabInterviewStatus): LabInterviewStatus {
  switch (status.phase) {
    case "setup":
      return {
        phase: "setup",
        label: status.label,
        detail: status.detail,
      };
    case "live": {
      const live: LabInterviewStatus = {
        phase: "live",
        label: status.label,
        detail: status.detail,
      };

      if (status.conversation !== undefined) live.conversation = status.conversation;

      return live;
    }

    case "ending":
      return {
        phase: "ending",
        label: status.label,
        detail: status.detail,
      };
    case "ended":
      const endedStatus: LabInterviewStatus = {
        phase: "ended",
        label: status.label,
        detail: status.detail,
        endStatus: status.endStatus,
      };

      if (status.transcriptWarning !== undefined) {
        endedStatus.transcriptWarning = status.transcriptWarning;
      }

      return endedStatus;
    case "failed": {
      const failed: LabInterviewStatus = {
        phase: "failed",
        label: status.label,
        detail: getFailedRuntimeStatusDetail(status),
        failureKind: status.failureKind,
      };

      // A Start refusal is a protocol code the page shows, not a debug fact.
      if (status.startRefusal !== undefined) failed.startRefusal = status.startRefusal;

      return failed;
    }
  }
}

function areLabRuntimeStatusesEqual(
  currentStatus: LabInterviewStatus,
  nextStatus: LabInterviewStatus,
): boolean {
  return JSON.stringify(currentStatus) === JSON.stringify(nextStatus);
}

/** Starts a run through the selected execution's client. */
type LabExecutionStart = (request: LabInterviewStartRequest) => Promise<LabInterviewSession>;

/**
 * The selected execution: its panel, whether its settings let a run start, and its client with
 * its settings as they are now, or `null` without a client.
 */
type LabSelectedExecution = Readonly<{
  panel: LabExecutionPanel;
  ready: boolean;
  start: LabExecutionStart | null;
}>;

/**
 * Mounts the Lab page in `appRoot`. Each mount keeps its own state, read and Start, which its
 * handle's `unmount` closes.
 */
export function mountInterviewLab(dependencies: InterviewLabDependencies): InterviewLabHandle {
  const { appRoot, labRunStore, labRealtimeClient } = dependencies;
  const labPromptStore = dependencies.labPromptStore ?? null;
  const reactRoot = createRoot(appRoot);
  const state = createInitialAppState(dependencies.liveInterviewPrompts ?? []);
  let mounted = true;
  let liveRuntimeSession: LabInterviewSession | null = null;
  let liveStartController: AbortController | null = null;
  let liveStartGeneration = 0;
  let transcriptListReadGeneration = 0;
  let transcriptDetailReadGeneration = 0;

  /** Applies a change and renders it; a closed page ignores the replies that arrive late. */
  function setState(nextState: Partial<AppState>): void {
    if (!mounted) return;
    Object.assign(state, nextState);
    render();
  }

  function render(): void {
    const execution = selectedExecution();

    flushSync(() => {
      reactRoot.render(
        createElement(InterviewLabShell, {
          activeSurface: state.activeSurface,
          runtimePhase: state.liveRuntimeStatus.phase,
          runId: state.liveInterviewId,
          liveInterviewSurface: createElement(LiveInterviewSurface, {
            // Each execution's page starts afresh, as each had its own page before.
            key: execution.panel.idPrefix,
            panel: execution.panel,
            editor: selectedEditor(),
            fields: conversationFields(),
            onFieldsChange: changeConversationFields,
            savedPrompts: {
              options: state.livePromptOptions,
              selectedPromptId: state.selectedPromptId,
              onPromptChange: selectLivePrompt,
              canSavePrompt:
                labPromptStore !== null &&
                state.livePrompt.status === "ready" &&
                state.livePrompt.prompt !== getSelectedLivePromptOption()?.content,
              onSavePrompt: saveLivePrompt,
            },
            conversationOptions: state.conversationOptions,
            selectedConversationId: state.selectedConversationId,
            conversationError: state.conversationError,
            onConversationChange: selectConversation,
            canStartInterview:
              conversationComplete() &&
              execution.ready &&
              selectedCanStart() &&
              !isRuntimeStarting(state.liveRuntimeStatus) &&
              state.liveRuntimeStatus.phase !== "live" &&
              state.liveRuntimeStatus.phase !== "ending",
            isLiveSessionActive:
              liveRuntimeSession !== null ||
              (liveStartController !== null && state.liveRuntimeStatus.phase === "setup"),
            isRunSettingsDisabled: areRunSettingsDisabled(),
            isRuntimeStarting: isRuntimeStarting(state.liveRuntimeStatus),
            liveInterviewId: state.liveInterviewId,
            maxDurationPresets: labMaxDurationPresets,
            selectedMaxDurationMs: state.selectedMaxDurationMs,
            onMaxDurationChange: selectMaxDurationMs,
            interruptionOptions: labInterruptionOptions,
            selectedInterruption: state.selectedInterruption,
            onInterruptionChange: selectInterruption,
            chosenProviders: chosenProviders(),
            languageOptions: labLanguageOptions(selectedOption(), chosenProviders()),
            selectedLanguage: state.selectedLanguage,
            onLanguageChange: selectLanguage,
            onStartInterview() {
              void startLiveInterview();
            },
            onEndInterview() {
              void endLiveInterview();
            },
            runtimeStatus: state.liveRuntimeStatus,
            statusClassName: getRuntimeStatusClass(state.liveRuntimeStatus),
            statusContent: getLiveStatusContent(state.liveRuntimeStatus),
          }),

          onSurfaceChange: selectSurface,
          transcriptSurface: createElement(TranscriptReviewSurface, {
            errorText: state.errorText,
            interviews: state.interviews,
            isLoadingInterview: state.isLoadingInterview,
            isLoadingList: state.isLoadingList,
            onRefresh() {
              void loadLabRuns();
            },
            onSelectInterview(runId: string) {
              void loadLabRun(runId);
            },
            selectedInterview: state.selectedInterview,
            selectedInterviewId: state.selectedInterviewId,
          }),
        }),
      );
    });
  }

  async function loadLabPrompts(store: LabPromptStore | null): Promise<void> {
    if (store === null) {
      setState({
        livePrompt: {
          status: "unavailable",
          message: "Set VITE_LAB_WORKER_URL before loading prompts.",
        },
      });

      return;
    }

    try {
      const prompts = await store.listLabPrompts();
      const selectedPrompt = prompts[0] ?? null;
      setState({
        livePromptOptions: prompts,
        selectedPromptId: selectedPrompt?.id ?? null,
        livePrompt: createLivePromptState(selectedPrompt),
      });
    } catch {
      setState({
        livePrompt: {
          status: "unavailable",
          message: "Could not load Lab prompts. Refresh to retry.",
        },
      });
    }
  }

  async function loadConversations(store: LabConversationStore | null): Promise<void> {
    if (store === null) {
      setState({
        conversationError: "Set VITE_LAB_WORKER_URL before loading conversation selections.",
      });

      return;
    }

    try {
      const catalog = await store.list();

      // Lab offers exactly the entries whose input format one of its editors makes.
      const options = catalog.selections.filter(
        (entry) => findLabConversationEditor(entry) !== undefined,
      );
      // Each panel starts from the settings its execution's entry recommends; Cascade's on the
      // first provider of each part whose key Runtime holds.
      const cascade = panelValues(cascadePartSettings(options), createCascadeRunSettings);
      const chosen = (option: LabConversationOption | undefined) =>
        option?.selection.execution.id === "cascade" && cascade !== null
          ? cascadeChosenProviders(cascade)
          : {};
      // The first entry Runtime can start; the first entry when it can start none.
      const selected =
        options.find((option) => canStartLabConversation(option, chosen(option))) ?? options[0];
      const language = languageFor(selected, state.selectedLanguage, chosen(selected));

      setState({
        conversationOptions: options,
        selectedConversationId: selected?.id ?? null,
        selectedLanguage: language,
        realtime: panelValues(modelSettings(options, "realtime"), createRealtimeRunSettings),
        geminiLive: panelValues(modelSettings(options, "gemini-live"), createGeminiLiveRunSettings),
        cascade: cascade === null ? null : applyCascadeLanguage(cascade, language),
        conversationError:
          options.length === 0 ? "No supported conversation selections are available." : null,
      });
    } catch {
      setState({ conversationError: "Could not load conversation selections. Refresh to retry." });
    }
  }

  function getSelectedLivePromptOption(): LabPromptOption | null {
    return state.livePromptOptions.find((option) => option.id === state.selectedPromptId) ?? null;
  }

  function areRunSettingsDisabled(): boolean {
    return (
      isRuntimeStarting(state.liveRuntimeStatus) ||
      state.liveRuntimeStatus.phase === "live" ||
      state.liveRuntimeStatus.phase === "ending"
    );
  }

  function selectLivePrompt(promptId: string): void {
    const promptOption = state.livePromptOptions.find((option) => option.id === promptId) ?? null;
    setState({
      selectedPromptId: promptOption?.id ?? null,
      livePrompt: createLivePromptState(promptOption),
    });
  }

  async function saveLivePrompt(choice: "replace" | "new", name?: string): Promise<string | null> {
    const selected = getSelectedLivePromptOption();

    if (labPromptStore === null || selected === null || state.livePrompt.status !== "ready")
      return "Prompt storage is unavailable.";
    const content = state.livePrompt.prompt;

    try {
      const saved =
        choice === "replace"
          ? await labPromptStore.updateLabPrompt(selected.id, content)
          : await labPromptStore.createLabPrompt(name ?? "", content);

      const options =
        choice === "replace"
          ? state.livePromptOptions.map((option) => (option.id === saved.id ? saved : option))
          : [...state.livePromptOptions, saved].sort((a, b) =>
              a.fileName.localeCompare(b.fileName),
            );

      setState({
        livePromptOptions: options,
        selectedPromptId: saved.id,
        livePrompt: { status: "ready", prompt: content },
      });

      return null;
    } catch (error) {
      if (error instanceof Error && error.message === "lab_prompt_name_taken")
        return "A saved prompt with that name already exists.";

      if (error instanceof Error && error.message === "invalid_lab_prompt_name")
        return "Use a name without slashes, up to 120 characters.";

      return "Could not save the prompt. Try again.";
    }
  }

  function selectMaxDurationMs(value: number): void {
    const duration = labMaxDurationPresets.find((preset) => preset.value === value);

    if (duration === undefined) {
      return;
    }

    setState({
      selectedMaxDurationMs: duration.value,
    });
  }

  function selectInterruption(value: string): void {
    const choice = labInterruptionOptions.find((option) => option.value === value);

    if (choice !== undefined) setState({ selectedInterruption: choice.value });
  }

  function selectLanguage(value: string): void {
    const choice = labLanguageOptions(selectedOption(), chosenProviders()).find(
      (option) => option.value === value,
    );

    if (choice !== undefined)
      setState({
        selectedLanguage: choice.value,
        // Cascade's voice follows the language.
        cascade: state.cascade === null ? null : applyCascadeLanguage(state.cascade, choice.value),
      });
  }

  function changeRealtimeSettings(change: RealtimeSettingsChange): void {
    if (state.realtime !== null)
      setState({ realtime: applyRealtimeSettingsChange(state.realtime, change) });
  }

  function changeGeminiLiveSettings(change: GeminiLiveSettingsChange): void {
    if (state.geminiLive !== null)
      setState({ geminiLive: applyGeminiLiveSettingsChange(state.geminiLive, change) });
  }

  /**
   * Applies an edit of Cascade's panel. A provider chosen may support other languages: the
   * language stays while they support it, and the voice follows the language.
   */
  function changeCascadeSettings(change: CascadeSettingsChange): void {
    if (state.cascade === null) return;
    const cascade = applyCascadeSettingsChange(state.cascade, change, state.selectedLanguage);
    const language = languageFor(
      selectedOption(),
      state.selectedLanguage,
      cascadeChosenProviders(cascade),
    );

    setState({ selectedLanguage: language, cascade: applyCascadeLanguage(cascade, language) });
  }

  function selectedOption(): LabConversationOption | undefined {
    return state.conversationOptions.find((option) => option.id === state.selectedConversationId);
  }

  /** The providers the page chose for the selected entry's parts: Cascade's panel's. */
  function chosenProviders(option = selectedOption()): LabChosenProviders {
    return option?.selection.execution.id === "cascade" && state.cascade !== null
      ? cascadeChosenProviders(state.cascade)
      : {};
  }

  /** Whether an entry is selected and Runtime reports it can start on the chosen providers. */
  function selectedCanStart(): boolean {
    const option = selectedOption();

    return option !== undefined && canStartLabConversation(option, chosenProviders(option));
  }

  /** The selected Conversation's editor; the provider-led one until an entry is selected. */
  function selectedEditor(): LabConversationEditor {
    return findLabConversationEditor(selectedOption()) ?? defaultLabConversationEditor;
  }

  function conversationFields(): LabConversationFields {
    return {
      livePrompt: state.livePrompt,
      finishToolDescription: state.finishToolDescription,
      farewell: state.farewell,
      maximumClosingDurationMs: state.maximumClosingDurationMs,
    };
  }

  /** Whether the selected Conversation's fields make a complete input: its editor's check. */
  function conversationComplete(): boolean {
    return isLabConversationComplete(
      selectedEditor(),
      conversationFields(),
      state.selectedMaxDurationMs,
    );
  }

  /**
   * The selected entry's execution, by its id: its panel, from its catalog entry, and the client of
   * its connection profile, Realtime's `realtime-v1` or Gemini Live's and Cascade's `ws-media-v1`. An entry whose
   * settings Lab cannot read, or none selected, starts nothing.
   */
  function selectedExecution(): LabSelectedExecution {
    const option = selectedOption();
    const unreadable = (name: string): LabSelectedExecution => ({
      panel: unavailableExecutionPanel(
        `Lab cannot read ${name}'s settings from Runtime's catalog. Refresh to retry.`,
      ),
      ready: false,
      start: null,
    });

    if (option === undefined)
      return { panel: unavailableExecutionPanel(null), ready: false, start: null };

    switch (option.selection.execution.id) {
      case "gemini-live": {
        const values = state.geminiLive;

        if (values === null) return unreadable(option.name);
        const wsClient = dependencies.labWsMediaClient ?? null;
        const executionSettings = { ...values.settings };

        return {
          panel: geminiLiveExecutionPanel({
            values,
            disabled: areRunSettingsDisabled(),
            onChange: changeGeminiLiveSettings,
          }),
          ready: geminiLiveSettingsReady(values),
          start:
            wsClient === null
              ? null
              : (request) =>
                  wsClient.start({
                    ...request,
                    runtimeConfig: { ...request.runtimeConfig, executionSettings },
                  }),
        };
      }

      case "cascade": {
        const values = state.cascade;

        if (values === null) return unreadable(option.name);
        const wsClient = dependencies.labWsMediaClient ?? null;
        // One group per part, its chosen provider's, as Runtime's catalog composes them.
        const executionSettings = cascadeExecutionSettings(values);

        return {
          panel: cascadeExecutionPanel({
            values,
            language: state.selectedLanguage,
            disabled: areRunSettingsDisabled(),
            onChange: changeCascadeSettings,
          }),
          ready: cascadeSettingsReady(values),
          start:
            wsClient === null
              ? null
              : (request) =>
                  wsClient.start({
                    ...request,
                    runtimeConfig: { ...request.runtimeConfig, executionSettings },
                  }),
        };
      }

      case "realtime": {
        const values = state.realtime;

        if (values === null) return unreadable(option.name);
        const client = labRealtimeClient;
        const realtimeSettings = { ...values.settings };

        return {
          panel: realtimeExecutionPanel({
            values,
            outputSettingsDisabled:
              isRuntimeStarting(state.liveRuntimeStatus) ||
              state.liveRuntimeStatus.phase === "ending",
            onChange: changeRealtimeSettings,
          }),
          ready: realtimeSettingsReady(values),
          start:
            client === null
              ? null
              : (request) =>
                  client.start({
                    ...request,
                    runtimeConfig: { ...request.runtimeConfig, realtimeSettings },
                  }),
        };
      }

      default:
        return unreadable(option.name);
    }
  }

  function changeConversationFields(change: Partial<LabConversationFields>): void {
    const next: Partial<AppState> = { ...change };

    if (change.farewell !== undefined && change.finishToolDescription === undefined) {
      const hasFarewell = change.farewell.trim().length > 0;

      if (hasFarewell && state.finishToolDescription === defaultFinishToolDescription) {
        next.finishToolDescription = defaultFarewellFinishToolDescription;
      } else if (
        !hasFarewell &&
        state.finishToolDescription === defaultFarewellFinishToolDescription
      ) {
        next.finishToolDescription = defaultFinishToolDescription;
      }
    }

    setState(next);
  }

  /**
   * Selects an entry, one Runtime cannot start included, so that its settings and the credentials
   * it lacks can be seen: only Start stays disabled.
   */
  function selectConversation(id: string): void {
    if (areRunSettingsDisabled() || id === state.selectedConversationId) return;
    const option = state.conversationOptions.find((entry) => entry.id === id);

    if (option === undefined) return;
    const language = languageFor(option, state.selectedLanguage, chosenProviders(option));

    setState({
      selectedConversationId: id,
      selectedLanguage: language,
      cascade: state.cascade === null ? null : applyCascadeLanguage(state.cascade, language),
    });
  }

  function createRuntimeConfigFromLabRunSettings(): LabInterviewConfig {
    return {
      ...selectedEditor().config(conversationFields()),
      selection: selectedOption()?.selection,
      maxDurationMs: state.selectedMaxDurationMs,
      interruption: state.selectedInterruption,
      language: state.selectedLanguage,
    };
  }

  async function loadLabRuns(preferredRunId?: string): Promise<void> {
    const readGeneration = ++transcriptListReadGeneration;
    transcriptDetailReadGeneration += 1;
    const store = labRunStore;

    if (store === null) {
      setState({
        errorText: "Set VITE_LAB_WORKER_URL before loading stored Interviews.",
      });

      return;
    }

    setState({
      isLoadingList: true,
      isLoadingInterview: false,
      errorText: null,
    });

    try {
      const interviews = await store.listLabRuns();

      if (readGeneration !== transcriptListReadGeneration) return;
      const selectedId = preferredRunId ?? state.selectedInterviewId ?? interviews[0]?.runId;

      setState({
        interviews,
        selectedInterview: null,
        selectedInterviewId: selectedId ?? null,
        isLoadingList: false,
      });

      if (selectedId !== undefined) {
        await loadLabRun(selectedId);
      }
    } catch (error) {
      if (readGeneration !== transcriptListReadGeneration) return;
      setState({
        isLoadingList: false,
        errorText: error instanceof Error ? error.message : "Could not load Transcripts.",
      });
    }
  }

  async function loadLabRun(id: string): Promise<void> {
    const readGeneration = ++transcriptDetailReadGeneration;
    const store = labRunStore;

    if (store === null) {
      setState({
        errorText: "Set VITE_LAB_WORKER_URL before opening a Transcript.",
      });

      return;
    }

    setState({
      selectedInterview: null,
      selectedInterviewId: id,
      isLoadingInterview: true,
      errorText: null,
    });

    try {
      const interview = await store.getLabRun(id);

      if (readGeneration !== transcriptDetailReadGeneration) return;

      setState({
        selectedInterview: interview,
        isLoadingInterview: false,
      });
    } catch (error) {
      if (readGeneration !== transcriptDetailReadGeneration) return;
      setState({
        isLoadingInterview: false,
        errorText: error instanceof Error ? error.message : "Could not open Transcript.",
      });
    }
  }

  async function startLiveInterview(): Promise<void> {
    const execution = selectedExecution();

    if (!execution.ready) return;

    if (!conversationComplete()) {
      setState({
        liveRuntimeStatus: createSetupFailedRuntimeStatus(),
      });

      return;
    }

    const activeLabRunStore = labRunStore;
    const startExecution = execution.start;

    if (activeLabRunStore === null) {
      setState({
        liveRuntimeStatus: createSetupFailedRuntimeStatus(),
      });

      return;
    }

    if (startExecution === null) {
      setState({
        liveRuntimeStatus: createSetupFailedRuntimeStatus(),
      });

      return;
    }

    const selectedPrompt = getSelectedLivePromptOption();
    const runtimeConfig = createRuntimeConfigFromLabRunSettings();

    const generation = ++liveStartGeneration;
    await cancelLiveRuntimeSession("Starting a new Interview.");

    if (generation !== liveStartGeneration) return;
    const controller = new AbortController();
    liveStartController = controller;

    setState({
      liveRuntimeStatus: {
        phase: "setup",
        label: "Starting Interview",
        detail: "Lab is preparing the interview.",
      },
    });

    const runtimeFailureRecorder: RuntimeFailureRecorder = { current: null };

    try {
      const startRequest: LabInterviewStartRequest = {
        signal: controller.signal,
        onRunAllocated(runIdentity) {
          if (generation !== liveStartGeneration) return;
          setState({
            liveInterviewId: runIdentity.runId,
          });

          let runtimeFailureEndPromise: Promise<void> | null = null;
          runtimeFailureRecorder.current = async () => {
            if (runtimeFailureEndPromise === null) {
              runtimeFailureEndPromise = activeLabRunStore.recordSetupFailureEnd({
                runId: runIdentity.runId,
                endedAt: Date.now(),
              });
            }

            await runtimeFailureEndPromise;
          };
        },
        runtimeConfig,
        onStatus(status) {
          if (generation !== liveStartGeneration) return;
          const liveRuntimeStatus = toLabRuntimeStatus(status);

          const shouldReleaseLiveSession =
            liveRuntimeStatus.phase === "ended" || liveRuntimeStatus.phase === "failed";

          if (shouldReleaseLiveSession) {
            liveRuntimeSession = null;
          }

          if (liveRuntimeStatus.phase === "failed" && liveRuntimeStatus.failureKind === "setup") {
            void (runtimeFailureRecorder.current?.() ?? Promise.resolve()).catch(() => undefined);
          }

          if (
            shouldReleaseLiveSession ||
            !areLabRuntimeStatusesEqual(state.liveRuntimeStatus, liveRuntimeStatus)
          ) {
            setState({
              liveRuntimeStatus,
            });
          }
        },
      };

      if (selectedPrompt !== null)
        startRequest.promptProvenance = createInterviewPromptProvenance({
          promptId: selectedPrompt.id,
          content: startRequest.runtimeConfig.instructions,
        });
      const session = await startExecution(startRequest);

      if (generation !== liveStartGeneration) {
        await session.cancel("Lab view replaced.");

        return;
      }

      liveRuntimeSession =
        session.getStatus().phase === "ended" || session.getStatus().phase === "failed"
          ? null
          : session;
      setState({
        liveInterviewId: session.handle.runId,
      });
    } catch (error) {
      if (generation !== liveStartGeneration) return;
      liveRuntimeSession = null;
      const recordFailure = runtimeFailureRecorder.current;
      await (recordFailure === null ? Promise.resolve() : recordFailure()).catch(() => undefined);

      if (generation !== liveStartGeneration) return;
      setState({
        liveRuntimeStatus: createSetupFailedRuntimeStatus(
          error instanceof Error || typeof error === "string" ? error : undefined,
        ),
      });
    }
  }

  async function cancelLiveRuntimeSession(reason: string): Promise<void> {
    liveStartController?.abort();

    if (liveRuntimeSession === null) {
      return;
    }

    const session = liveRuntimeSession;
    liveRuntimeSession = null;
    await session.cancel(reason);
  }

  async function endLiveInterview(): Promise<void> {
    if (liveRuntimeSession === null) {
      if (state.liveRuntimeStatus.phase === "setup") {
        liveStartController?.abort("participant_stopped");
        setState({
          liveRuntimeStatus: {
            phase: "ending",
            label: "Resolving Interview",
            detail: "Local participation stopped; the experiment outcome is still being resolved.",
          },
        });

        return;
      }

      if (labRunStore === null) {
        setState({
          liveRuntimeStatus: createSetupFailedRuntimeStatus(),
        });
      }

      return;
    }

    const session = liveRuntimeSession;
    const generation = liveStartGeneration;

    try {
      const result = await session.complete("participant_stopped");

      if (generation !== liveStartGeneration) return;
      liveRuntimeSession = null;

      setState({
        activeSurface:
          result.transcriptEvidence.turnCount > 0 ? "transcripts" : state.activeSurface,
        liveInterviewId: result.runId,
        liveRuntimeStatus: toLabRuntimeStatus(session.getStatus()),
      });

      if (result.transcriptEvidence.turnCount > 0) {
        await loadLabRuns(result.runId);
      }
    } catch {
      if (generation !== liveStartGeneration) return;
      liveRuntimeSession = null;
      setState({
        liveRuntimeStatus: toLabRuntimeStatus(session.getStatus()),
      });
    }
  }

  function selectSurface(surface: Surface): void {
    if (state.activeSurface === surface) {
      return;
    }

    setState({ activeSurface: surface });

    if (surface === "transcripts") {
      void loadLabRuns();
    }
  }

  render();

  if (dependencies.labConversationStore !== undefined)
    void loadConversations(dependencies.labConversationStore);
  void loadLabRuns();

  if (dependencies.labPromptStore !== undefined) {
    void loadLabPrompts(dependencies.labPromptStore);
  }

  return {
    unmount() {
      if (!mounted) return;
      mounted = false;
      liveStartGeneration += 1;
      transcriptListReadGeneration += 1;
      transcriptDetailReadGeneration += 1;
      liveStartController?.abort();
      liveStartController = null;
      const session = liveRuntimeSession;
      liveRuntimeSession = null;
      void session?.cancel("Lab view closed.").catch(() => undefined);
      reactRoot.unmount();
    },
  };
}
