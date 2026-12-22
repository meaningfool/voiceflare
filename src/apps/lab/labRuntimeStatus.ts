/**
 * The run status the Lab page shows, shared by its interactive page (`InterviewLab.ts`) and its
 * direct runner (`directRunner.ts`), so that both report a Run's phase, its live state and why it
 * failed in the same words: the status a Lab client reports, normalized, and its label and detail.
 */
import { isMissingCredentialsRefusal } from "../../../worker/shared/contracts/conversationSelection.ts";
import type { LabInterviewStatus } from "./interviewClient";
import { RUNTIME_WORKER_UNAVAILABLE_MESSAGE } from "./realtimeClient/realtimeSignaling";
import { LabStartRefused } from "./wsMediaClient/wsMediaSignaling";

type SetupFailureInput = Error | string | undefined;

export function createReadyRuntimeStatus(): LabInterviewStatus {
  return {
    phase: "setup",
    label: "Ready",
    detail: "Start a local Interview when you are ready.",
  };
}

export function createSetupFailedRuntimeStatus(error?: SetupFailureInput): LabInterviewStatus {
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

export function isRuntimeStarting(status: LabInterviewStatus): boolean {
  return status.phase === "setup" && status.label !== "Ready";
}

export function getRuntimeStatusClass(status: LabInterviewStatus): string {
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

export function getLiveStatusContent(status: LabInterviewStatus): LabLiveStatusContent {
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

export function toLabRuntimeStatus(status: LabInterviewStatus): LabInterviewStatus {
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
