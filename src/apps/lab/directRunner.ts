/**
 * Lab's direct runner, at `/?mode=direct` on Lab's own origin: a minimal page that starts a
 * `ws-media-v1` Run from a raw JSON Start, with no form editor, so that automated voice tests can
 * run any Conversation Runtime supports over `ws-media-v1`, whatever its input format.
 *
 * The Start JSON names the selection, the input, pre-built and opaque, which Runtime checks, the
 * execution's settings, the interruption, the language and the Run's limits, `maxDurationMs` and
 * an optional `maximumClosingDurationMs`, which the page waits for. It names no saved prompt, so
 * the Start carries no prompt provenance.
 *
 * The Run goes through Lab's own `ws-media-v1` client (`wsMediaClient/labWsMediaClient.ts`), the
 * one the interactive page uses, with its media, signaling and participation, and the page shows
 * it as that page does (`labRuntimeStatus.ts`): the Run's phase and id on the element
 * `data-testid="lab-interview"`, its live Conversation state, its status, `role="status"`, which
 * also names why a Start failed, and the same Start and End controls. A setup failure's end is
 * recorded in Lab as that page records it.
 */
import { Result, Schema } from "effect";
import type { LabRunStore } from "./data/labRunStore";
import {
  labConversationLabel,
  type LabInterviewSession,
  type LabInterviewStatus,
} from "./interviewClient";
import {
  createReadyRuntimeStatus,
  createSetupFailedRuntimeStatus,
  getLiveStatusContent,
  isRuntimeStarting,
  toLabRuntimeStatus,
} from "./labRuntimeStatus";
import type { LabWsMediaClient } from "./wsMediaClient/labWsMediaClient";

/** The direct runner's dependencies: Lab's `ws-media-v1` client and its Run store, when set. */
type DirectRunnerDependencies = Readonly<{
  appRoot: HTMLElement;
  labWsMediaClient: LabWsMediaClient | null;
  labRunStore: LabRunStore | null;
}>;

/** A mounted direct runner. */
type DirectRunnerHandle = Readonly<{
  /** Closes the page: aborts a pending Start, cancels the live session and empties its root. */
  unmount: () => void;
}>;

const Version = Schema.Int.check(Schema.isGreaterThan(0));

const SelectionPart = Schema.Struct({ id: Schema.NonEmptyString, version: Version });

const Milliseconds = Schema.Int.check(Schema.isGreaterThan(0));

/** A setting's value: text or a number, or, for an execution of parts, one part's settings. */
const ExecutionSetting = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite])),
]);

/**
 * The direct runner's Start, as JSON, with no other field: what Lab's Start of a Run carries but
 * its attempt and its connection, which the page makes, and the limits the page waits for.
 */
const DirectRunStart = Schema.Struct({
  selection: Schema.Struct({ conversation: SelectionPart, execution: SelectionPart }),
  agentInput: Schema.MutableJson,
  executionSettings: Schema.Record(Schema.String, ExecutionSetting),
  interruption: Schema.Literals(["allowed", "not_allowed"]),
  language: Schema.NonEmptyString,
  maxDurationMs: Milliseconds,
  maximumClosingDurationMs: Schema.optionalKey(Milliseconds),
});

const decodeDirectRunStart = Schema.decodeUnknownResult(Schema.fromJsonString(DirectRunStart), {
  onExcessProperty: "error",
});

/** Whether a status is final: the Run ended, or never started. */
const settled = (status: LabInterviewStatus) =>
  status.phase === "ended" || status.phase === "failed";

/** A setup failure as the page shows it, naming what failed when the Lab page's words do not. */
function setupFailed(error: Error | string | undefined): LabInterviewStatus {
  const status = createSetupFailedRuntimeStatus(error);
  const errorText = error instanceof Error ? error.message : error;

  return status.phase === "failed" && status.startRefusal === undefined && errorText !== undefined
    ? { ...status, errorText }
    : status;
}

/** Mounts the direct runner in `appRoot`. */
export function mountDirectRunner(dependencies: DirectRunnerDependencies): DirectRunnerHandle {
  const { appRoot, labWsMediaClient, labRunStore } = dependencies;
  let mounted = true;
  let status = createReadyRuntimeStatus();
  let runId: string | null = null;
  let session: LabInterviewSession | null = null;
  let startController: AbortController | null = null;
  let generation = 0;

  document.title = "Interview Lab · direct runner";
  const surface = document.createElement("main");
  surface.className = "app-shell";
  surface.dataset["testid"] = "lab-interview";

  const title = document.createElement("h1");
  title.textContent = "Interview Lab · direct runner";

  const startLabel = document.createElement("label");
  startLabel.htmlFor = "direct-run-start";
  startLabel.textContent = "Start JSON";
  const startJson = document.createElement("textarea");
  startJson.id = "direct-run-start";
  startJson.rows = 16;
  startJson.spellcheck = false;
  startJson.placeholder =
    '{ "selection": …, "agentInput": …, "executionSettings": …, "interruption": …, "language": …, "maxDurationMs": … }';

  const statusRegion = document.createElement("div");
  statusRegion.setAttribute("role", "status");
  statusRegion.setAttribute("aria-live", "polite");
  const statusLabel = document.createElement("strong");
  const statusDetail = document.createElement("p");
  const statusError = document.createElement("p");
  statusRegion.append(statusLabel, statusDetail, statusError);

  // Runtime's live Conversation state, on the page only while it has one, as on Lab's page.
  const conversationState = document.createElement("p");
  conversationState.dataset["testid"] = "conversation-state";

  const startButton = document.createElement("button");
  startButton.type = "button";
  startButton.dataset["testid"] = "lab-start-interview";
  startButton.addEventListener("click", () => void start());

  const endButton = document.createElement("button");
  endButton.type = "button";
  endButton.dataset["testid"] = "lab-finish-interview";
  endButton.textContent = "End Interview";
  endButton.addEventListener("click", () => void end());

  const runLabel = document.createElement("p");

  surface.append(title, startLabel, startJson, statusRegion, startButton, endButton, runLabel);
  appRoot.replaceChildren(surface);

  /** Shows the Run as the interactive page does: its phase, id, status and live state. */
  function render(): void {
    surface.dataset["runtimePhase"] = status.phase;

    if (runId === null) delete surface.dataset["liveRunId"];
    else surface.dataset["liveRunId"] = runId;
    const content = getLiveStatusContent(status);
    statusLabel.textContent = content.label;
    statusDetail.textContent = content.detail;
    statusError.textContent =
      status.phase === "failed" && status.errorText !== undefined ? status.errorText : "";

    const conversation = status.phase === "live" ? status.conversation : undefined;

    if (conversation === undefined) conversationState.remove();
    else {
      conversationState.textContent = labConversationLabel(conversation);

      if (conversation.phase === "closing")
        conversationState.dataset["farewell"] = String(conversation.farewell);
      else delete conversationState.dataset["farewell"];
      statusRegion.after(conversationState);
    }

    const busy = isRuntimeStarting(status) || status.phase === "live" || status.phase === "ending";
    startButton.disabled = busy || labWsMediaClient === null;
    startButton.textContent = isRuntimeStarting(status) ? "Starting" : "Start Interview";
    startJson.disabled = busy;
    const liveSessionActive =
      session !== null || (startController !== null && status.phase === "setup");
    endButton.hidden = !liveSessionActive || status.phase === "ending";
    runLabel.textContent = `Interview ID: ${runId ?? "Not started"}`;
  }

  function show(next: LabInterviewStatus): void {
    if (!mounted) return;
    status = next;
    render();
  }

  async function start(): Promise<void> {
    if (startButton.disabled || labWsMediaClient === null) return;
    const decoded = decodeDirectRunStart(startJson.value);

    if (Result.isFailure(decoded)) {
      show(setupFailed(new Error(`The Start JSON does not read: ${decoded.failure.message}`)));

      return;
    }

    const direct = decoded.success;
    const current = ++generation;
    await cancelSession("Starting a new Interview.");

    if (current !== generation) return;
    const controller = new AbortController();
    startController = controller;
    runId = null;
    show({
      phase: "setup",
      label: "Starting Interview",
      detail: "Lab is preparing the interview.",
    });

    // A setup failure's end goes to Lab once, as the interactive page records it, once Lab
    // allocated the Run.
    const setupFailure: { record: (() => Promise<void>) | null } = { record: null };

    try {
      const started = await labWsMediaClient.start({
        signal: controller.signal,
        runtimeConfig: {
          selection: direct.selection,
          executionSettings: direct.executionSettings,
          interruption: direct.interruption,
          language: direct.language,
          maxDurationMs: direct.maxDurationMs,
          ...(direct.maximumClosingDurationMs === undefined
            ? {}
            : { maximumClosingDurationMs: direct.maximumClosingDurationMs }),
        },
        agentInput: direct.agentInput,
        onRunAllocated(identity) {
          if (current !== generation) return;
          runId = identity.runId;
          let recorded: Promise<void> | null = null;
          setupFailure.record = () => {
            recorded ??=
              labRunStore?.recordSetupFailureEnd({ runId: identity.runId, endedAt: Date.now() }) ??
              Promise.resolve();

            return recorded;
          };
          render();
        },
        onStatus(reported) {
          if (current !== generation) return;
          const next = toLabRuntimeStatus(reported);

          if (next.phase === "failed" && next.failureKind === "setup")
            void (setupFailure.record?.() ?? Promise.resolve()).catch(() => undefined);

          if (settled(next)) session = null;
          show(next);
        },
      });

      if (current !== generation) {
        await started.cancel("Direct runner replaced.");

        return;
      }

      session = settled(started.getStatus()) ? null : started;
      runId = started.handle.runId;
      render();
    } catch (error) {
      if (current !== generation) return;
      session = null;
      await (setupFailure.record?.() ?? Promise.resolve()).catch(() => undefined);

      if (current !== generation) return;
      show(setupFailed(error instanceof Error || typeof error === "string" ? error : undefined));
    }
  }

  /** The participant's Stop, as the interactive page's End: the page goes silent first. */
  async function end(): Promise<void> {
    if (session === null) {
      if (status.phase === "setup" && startController !== null) {
        startController.abort("participant_stopped");
        show({
          phase: "ending",
          label: "Resolving Interview",
          detail: "Local participation stopped; the experiment outcome is still being resolved.",
        });
      }

      return;
    }

    const ending = session;
    const current = generation;

    try {
      await ending.complete("participant_stopped");
    } catch {
      /* The status names the outcome Lab could not confirm. */
    }

    if (current !== generation) return;
    session = null;
    show(toLabRuntimeStatus(ending.getStatus()));
  }

  async function cancelSession(reason: string): Promise<void> {
    startController?.abort();
    startController = null;
    const previous = session;
    session = null;
    await previous?.cancel(reason);
  }

  render();

  return {
    unmount() {
      if (!mounted) return;
      mounted = false;
      generation += 1;
      void cancelSession("Direct runner closed.").catch(() => undefined);
      appRoot.replaceChildren();
    },
  };
}
