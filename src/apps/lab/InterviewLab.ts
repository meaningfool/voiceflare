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
import type { LabInterviewInput } from "./data/conversationPresets";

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
import type { LabPromptOption, LabPromptStore } from "./labPrompts";
import { InterviewLabShell } from "./InterviewLabShell";
import { LiveInterviewSurface, type LabMaxDurationPreset } from "./LiveInterviewSurface";
import {
  defaultLabConversationEditor,
  findLabConversationEditor,
  type LabConversationDraft,
  type LabConversationEditor,
  type LabConversationFields,
  type LabConversationFieldsChange,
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
import {
  createReadyRuntimeStatus,
  createSetupFailedRuntimeStatus,
  getLiveStatusContent,
  getRuntimeStatusClass,
  isRuntimeStarting,
  toLabRuntimeStatus,
} from "./labRuntimeStatus";
import type { LabWsMediaClient } from "./wsMediaClient/labWsMediaClient";

export type InterviewLabSurface = "liveInterview" | "transcripts";

type Surface = InterviewLabSurface;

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
  /**
   * The Cascade panel's values of each Cascade entry, by its id, from its parts' providers: each
   * combination keeps its own, so one's settings and decision model never reach another's Start.
   */
  cascade: ReadonlyMap<string, CascadeRunSettings>;
  /** The instructions of Lab's saved prompts, which every editor that offers them shares. */
  livePrompt: LiveInterviewPromptState;
  conversationOptions: readonly LabConversationOption[];
  selectedConversationId: string | null;
  conversationError: string | null;
  /**
   * Each combination's own Conversation fields, by its id, once edited: its farewell among them,
   * so that no combination's farewell reaches another's Start. Before an entry is selected, the
   * page's edits are kept under `""`.
   */
  drafts: ReadonlyMap<string, LabConversationDraft>;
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
 * The settings of each provider of a Cascade entry's parts, as the entry declares them, those Lab
 * can read: its three parts', and its decision model's when its conversation observes.
 */
function cascadePartSettings(entry: LabConversationOption): CascadePartSettings {
  const read = (part: string) =>
    labPartProviders(entry, part).flatMap((declared) => {
      const settings = readProviderSettings(declared);
      const { provider, held, languages } = declared;

      return settings === null
        ? []
        : [{ provider, held, settings, ...(languages === undefined ? {} : { languages }) }];
    });

  const parts = {
    speechInput: read("speechInput"),
    languageModel: read("languageModel"),
    speechOutput: read("speechOutput"),
  };

  return entry.parts.some(({ part }) => part === "decisionModel")
    ? { ...parts, decisionModel: read("decisionModel") }
    : parts;
}

/**
 * The Cascade panel's values of each Cascade entry Lab can read, by its id: each part on the first
 * provider whose key Runtime holds, at the settings each recommends.
 */
function cascadeRunSettings(
  options: readonly LabConversationOption[],
): ReadonlyMap<string, CascadeRunSettings> {
  return new Map(
    options.flatMap((option) => {
      if (option.selection.execution.id !== "cascade") return [];
      const values = createCascadeRunSettings(cascadePartSettings(option));

      return values === null ? [] : [[option.id, values] as const];
    }),
  );
}

/** The map with one key's value set. */
function withEntry<Value>(
  map: ReadonlyMap<string, Value>,
  key: string,
  value: Value,
): ReadonlyMap<string, Value> {
  return new Map([...map, [key, value]]);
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
    cascade: new Map(),
    livePrompt: createLivePromptState(selectedPrompt),
    conversationOptions: [],
    selectedConversationId: null,
    conversationError: null,
    drafts: new Map(),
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

function areLabRuntimeStatusesEqual(
  currentStatus: LabInterviewStatus,
  nextStatus: LabInterviewStatus,
): boolean {
  return JSON.stringify(currentStatus) === JSON.stringify(nextStatus);
}

/**
 * Starts a run through the selected execution's client, with the input the selected Conversation's
 * editor built: a `ws-media-v1` client sends it as it is, and Realtime's builds its own from the
 * editor's fields.
 */
type LabExecutionStart = (
  request: LabInterviewStartRequest,
  agentInput: LabInterviewInput,
) => Promise<LabInterviewSession>;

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
              offered: execution.panel.savedPrompts && selectedEditor().savedPrompts,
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
              conversationInput() !== null &&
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
      // Each panel starts from the settings its execution's entry recommends; each Cascade entry's
      // on the first provider of each of its parts whose key Runtime holds.
      const cascade = cascadeRunSettings(options);
      const chosen = (option: LabConversationOption | undefined) => {
        const values = option === undefined ? undefined : cascade.get(option.id);

        return values === undefined ? {} : cascadeChosenProviders(values);
      };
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
        cascade: withCascadeLanguage(cascade, selected?.id, language),
        drafts: adoptUnselectedDraft(selected),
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
        cascade: withCascadeLanguage(state.cascade, state.selectedConversationId, choice.value),
      });
  }

  /** Each Cascade entry's values, the entry's voices following the language. */
  function withCascadeLanguage(
    cascade: ReadonlyMap<string, CascadeRunSettings>,
    id: string | null | undefined,
    language: LabLanguage,
  ): ReadonlyMap<string, CascadeRunSettings> {
    const values = id === null || id === undefined ? undefined : cascade.get(id);

    return id === null || id === undefined || values === undefined
      ? cascade
      : withEntry(cascade, id, applyCascadeLanguage(values, language));
  }

  /**
   * The drafts, the fields edited before any entry was selected becoming the selected entry's,
   * when its editor is theirs.
   */
  function adoptUnselectedDraft(
    selected: LabConversationOption | undefined,
  ): ReadonlyMap<string, LabConversationDraft> {
    const unselected = state.drafts.get("");

    return selected === undefined ||
      unselected === undefined ||
      findLabConversationEditor(selected)?.inputContract !== unselected.contract
      ? state.drafts
      : withEntry(state.drafts, selected.id, unselected);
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
    const id = state.selectedConversationId;
    const current = id === null ? undefined : state.cascade.get(id);

    if (id === null || current === undefined) return;
    const cascade = applyCascadeSettingsChange(current, change, state.selectedLanguage);
    const language = languageFor(
      selectedOption(),
      state.selectedLanguage,
      cascadeChosenProviders(cascade),
    );

    setState({
      selectedLanguage: language,
      cascade: withEntry(state.cascade, id, applyCascadeLanguage(cascade, language)),
    });
  }

  function selectedOption(): LabConversationOption | undefined {
    return state.conversationOptions.find((option) => option.id === state.selectedConversationId);
  }

  /** The providers the page chose for an entry's parts: its Cascade panel's. */
  function chosenProviders(option = selectedOption()): LabChosenProviders {
    const values = option === undefined ? undefined : state.cascade.get(option.id);

    return values === undefined ? {} : cascadeChosenProviders(values);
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

  /** The selected entry's own fields: its editor's starting ones until they are edited. */
  function conversationFields(): LabConversationFields {
    const editor = selectedEditor();
    const draft = state.drafts.get(state.selectedConversationId ?? "");

    return {
      livePrompt: state.livePrompt,
      draft: draft?.contract === editor.inputContract ? draft : editor.initialDraft,
    };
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
              : (request, agentInput) =>
                  wsClient.start({
                    ...request,
                    runtimeConfig: { ...request.runtimeConfig, executionSettings },
                    agentInput,
                  }),
        };
      }

      case "cascade": {
        const values = state.cascade.get(option.id);

        if (values === undefined) return unreadable(option.name);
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
              : (request, agentInput) =>
                  wsClient.start({
                    ...request,
                    runtimeConfig: { ...request.runtimeConfig, executionSettings },
                    agentInput,
                  }),
        };
      }

      case "realtime": {
        const values = state.realtime;

        if (values === null) return unreadable(option.name);
        const client = labRealtimeClient;
        const realtimeSettings = { ...values.settings };
        // Realtime's client builds its Start's input itself, from the editor's fields.
        const clientConfig = selectedEditor().clientConfig;
        const fields = conversationFields();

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
            client === null || clientConfig === null
              ? null
              : (request) =>
                  client.start({
                    ...request,
                    runtimeConfig: {
                      ...request.runtimeConfig,
                      ...clientConfig(fields),
                      realtimeSettings,
                    },
                  }),
        };
      }

      default:
        return unreadable(option.name);
    }
  }

  /** Applies an edit: the saved prompt's instructions, or the selected entry's own fields. */
  function changeConversationFields({ livePrompt, draft }: LabConversationFieldsChange): void {
    setState({
      ...(livePrompt === undefined ? {} : { livePrompt }),
      ...(draft === undefined
        ? {}
        : { drafts: withEntry(state.drafts, state.selectedConversationId ?? "", draft) }),
    });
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
      cascade: withCascadeLanguage(state.cascade, id, language),
    });
  }

  /**
   * The Start's config: the selected entry, the run's limits, the closing's as the input names it,
   * and the participant's choices. The Conversation's fields travel in the input.
   */
  function createRuntimeConfigFromLabRunSettings(
    agentInput: LabInterviewInput,
  ): LabInterviewConfig {
    return {
      selection: selectedOption()?.selection,
      maxDurationMs: state.selectedMaxDurationMs,
      maximumClosingDurationMs: agentInput.maximumClosingDurationMs,
      interruption: state.selectedInterruption,
      language: state.selectedLanguage,
    };
  }

  /** The selected Conversation's input, as its editor builds it; none when its fields are incomplete. */
  function conversationInput(): LabInterviewInput | null {
    try {
      return selectedEditor().build(conversationFields(), state.selectedMaxDurationMs);
    } catch {
      return null;
    }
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
    const agentInput = conversationInput();

    if (agentInput === null) {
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

    // Only a Conversation whose instructions come from Lab's saved prompts names the one its
    // Start's instructions came from.
    const savedPrompt =
      execution.panel.savedPrompts && selectedEditor().savedPrompts
        ? getSelectedLivePromptOption()
        : null;
    const instructions = state.livePrompt.status === "ready" ? state.livePrompt.prompt : null;
    const runtimeConfig = createRuntimeConfigFromLabRunSettings(agentInput);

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

      if (savedPrompt !== null && instructions !== null)
        startRequest.promptProvenance = createInterviewPromptProvenance({
          promptId: savedPrompt.id,
          content: instructions,
        });
      const session = await startExecution(startRequest, agentInput);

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
