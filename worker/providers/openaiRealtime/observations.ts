import type { ConversationToolInvocation } from "../../runtime/nodeContentContracts.ts";
import type { ConversationUsageEvidence } from "../../runtime/runtimeUsage.ts";

/**
 * What the Realtime kit reads from OpenAI's events, as package 7's runtime received them
 * (`interviewFinalizationModel.ts` until #1080, which defined these types): each observation in
 * the order the side connection carried it. The interview host's Realtime driver reads them
 * (`worker/runtime-core/executions/realtime/driverMessages.ts`).
 */
export type ProviderResponseTerminalStatus = "completed" | "cancelled" | "failed" | "incomplete";

export type ProviderObservationOrder = Readonly<{
  toolInvocations?: readonly ConversationToolInvocation[];
  providerEventId?: string;
  generation: number;
  sequence: number;
  /** Runtime receipt time of a native observation. */
  observedAt?: number;
  /** The usage the execution reports with this observation. */
  usage?: readonly ConversationUsageEvidence[];
}>;

export type ProviderTranscriptItemObservation = Readonly<{
  nonTranscript?: boolean;
  text?: string;
  itemId: string;
  previousItemId?: string;
  role?: "participant" | "conversationAgent";
  responseId?: string;
  outputIndex?: number;
}>;

export type ExecutionObservation = ProviderObservationOrder &
  (
    | { kind: "session_activity_observed"; at: number }
    | {
        kind: "transcript_item_observed";
        nonTranscript?: boolean;
        itemId: string;
        previousItemId?: string;
        role?: "participant" | "conversationAgent";
        responseId?: string;
        outputIndex?: number;
        contentIndex?: number;
      }
    | { kind: "participant_answer_created"; itemId: string }
    | {
        kind: "participant_answer_transcribed";
        itemId: string;
        contentIndex?: number;
        text?: string;
      }
    | { kind: "participant_answer_transcription_failed"; itemId: string; code?: string }
    | {
        kind: "agent_transcript_finalized";
        itemId: string;
        responseId?: string;
        text?: string;
      }
    | { kind: "reply_started"; responseId: string }
    | {
        kind: "reply_generated";
        responseId: string;
        status?: Exclude<ProviderResponseTerminalStatus, "cancelled">;
        transcriptItems?: readonly ProviderTranscriptItemObservation[];
        transcriptInventoryComplete?: boolean;
      }
    | {
        kind: "reply_cancelled";
        responseId: string;
        transcriptItems?: readonly ProviderTranscriptItemObservation[];
        transcriptInventoryComplete?: boolean;
      }
    | { kind: "reply_delivery_started"; responseId?: string }
    | {
        kind: "reply_delivery_stopped";
        responseId?: string;
        playbackEndsAt?: number;
      }
    | {
        kind: "session_error_observed";
        eventId?: string;
        code?: string;
      }
    | { kind: "nothing_to_settle"; commandId: string }
    | { kind: "nothing_to_cancel"; commandId: string }
    | { kind: "session_closed_observed"; at: number }
  );
