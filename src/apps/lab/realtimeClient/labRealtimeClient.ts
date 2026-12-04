import type { LiveInterviewSetupStatus } from "./liveInterview";
import type { LabRealtimeSettings } from "./labRealtimeSettings";
import type { LabRunEndReason } from "../data/labRunStore";
import { getLiveInterviewStatusContent } from "./liveInterview";
import type {
  LabInterviewClient,
  LabInterviewConfig,
  LabInterviewStartRequest,
  LabInterviewStatus,
} from "../interviewClient";

/** The Realtime client's interview: the shared config and the Realtime run settings. */
export type LabRealtimeClientConfig = LabInterviewConfig & {
  realtimeSettings?: LabRealtimeSettings;
};

export type LabRealtimeClientStartRequest = LabInterviewStartRequest<LabRealtimeClientConfig>;

export type LabRealtimeClient = LabInterviewClient<LabRealtimeClientConfig>;

export type LabRealtimeClientTranscriptCompletionRequest = {
  completionStatus: "sidebandClosed" | "timedOut" | "sidebandUnavailable";
  completionReviewStatus: "clean" | "warning";
  completionDebugText: string;
  endReason: LabRunEndReason;
};

export type LabRealtimeClientTranscriptCompletionResult = {
  endedAt: number;
  transcriptTurnCount: number;
};

export type LabRealtimeClientTranscriptOutput = {
  complete: (
    request: LabRealtimeClientTranscriptCompletionRequest,
  ) => Promise<LabRealtimeClientTranscriptCompletionResult>;
};

export type LabRealtimeClientOutputs = {
  transcript: LabRealtimeClientTranscriptOutput;
};

export function mapLiveInterviewStatusToRuntimeStatus(
  status: LiveInterviewSetupStatus,
): LabInterviewStatus {
  const content = getLiveInterviewStatusContent(status);

  switch (status) {
    case "idle":
    case "creatingInterview":
    case "requestingMicrophone":
    case "microphoneReady":
    case "openingRealtimeCall":
    case "openingSideband":
      return {
        phase: "setup",
        label: content.label,
        detail: content.detail,
      };
    case "live":
      return {
        phase: "live",
        label: content.label,
        detail: content.detail,
      };
    case "finalizing":
      return {
        phase: "ending",
        label: content.label,
        detail: content.detail,
      };
    case "completed":
      return {
        phase: "ended",
        label: content.label,
        detail: content.detail,
        endStatus: "ended",
      };
    case "completedWithWarning":
      return {
        phase: "ended",
        label: content.label,
        detail: content.detail,
        endStatus: "endedWithWarning",
        transcriptWarning: {
          reviewStatus: "warning",
          summary: content.detail,
        },
      };
    case "completionFailed":
      return {
        phase: "failed",
        label: content.label,
        detail: content.detail,
        failureKind: "ending",
      };
    case "setupFailed":
      return {
        phase: "failed",
        label: content.label,
        detail: content.detail,
        failureKind: "setup",
      };
  }
}
