import type { ConversationSelection } from "../../../worker/shared/contracts/conversationSelection.ts";
import type { ConnectionPayload } from "../../../worker/shared/contracts/runtimeConnection.ts";
import type { InterviewPromptProvenance } from "./data/interviewPrompt";
import type { LabRunEndReason } from "./data/labRunStore";
import type { Transcript, TranscriptCompletionReviewStatus } from "../../shared/browser/transcript";

/**
 * What a Lab client offers, as the Realtime client does: the Lab page starts, follows and ends
 * an interview through this contract alone. A client adds its own execution settings to
 * `LabInterviewConfig`.
 */

/**
 * Whether the participant may interrupt the interviewer during the run: the Start's
 * `interruption`, which every execution honours.
 */
export type LabInterruption = "allowed" | "not_allowed";

/**
 * The participant's language for the run: the Start's `language`, a language tag the selected
 * execution's providers support, as Runtime's catalog lists them.
 */
export type LabLanguage = string;

/**
 * The interview a Lab client starts: the selected Conversation's fields and the run's limits. A
 * Start whose input is pre-built (`LabInterviewStartRequest.agentInput`) names no Conversation
 * fields: its limits, `maxDurationMs` and `maximumClosingDurationMs`, are what the page waits for.
 */
export type LabInterviewConfig = {
  /** The agent's instructions, which the provider-led input builder requires. */
  instructions?: string | undefined;
  finishToolDescription?: string | undefined;
  /** The closing's farewell; blank or absent, the closing speaks none. */
  farewell?: string | undefined;
  maximumClosingDurationMs?: number | undefined;
  selection?: ConversationSelection | undefined;
  maxDurationMs: number;
  interruption: LabInterruption;
  language: LabLanguage;
};

export type LabInterviewRunIdentity = {
  runId: string;
  startedAt: number;
};

/**
 * A Start's input, pre-built by the caller and sent as it is: opaque JSON in any input format the
 * selected combination accepts, which Runtime checks. Only a client whose Start carries opaque input
 * takes one, the `ws-media-v1` client; the Realtime client's Start keeps its builder's typed input.
 */
export type LabOpaqueAgentInput = ConnectionPayload;

export type LabInterviewStartRequest<
  Config extends LabInterviewConfig = LabInterviewConfig,
  AgentInput extends LabOpaqueAgentInput = never,
> = {
  signal?: AbortSignal;
  runtimeConfig: Config;
  /**
   * The Start's input as the caller built it, sent as it is, and then `runtimeConfig` needs no
   * instructions. A `ws-media-v1` client's Start always carries one: Lab's page builds it with the
   * selected Conversation's editor, the direct runner takes it as raw JSON. A client that takes
   * none, Realtime's, builds its input from `runtimeConfig` with the Conversation's builder.
   */
  agentInput?: AgentInput | undefined;
  /** The saved prompt the Start's instructions came from, when the page started from one. */
  promptProvenance?: InterviewPromptProvenance;
  onRunAllocated?: (runIdentity: LabInterviewRunIdentity) => void;
  onStatus?: LabInterviewStatusListener;
};

type LabInterviewTranscriptWarning = {
  reviewStatus: TranscriptCompletionReviewStatus;
  summary: string;
};

export type LabInterviewTranscriptEvidence = {
  transcript: Transcript;
  turnCount: number;
  capturedAt?: number;
  warning?: LabInterviewTranscriptWarning;
};

type LabInterviewEndStatus = "ended" | "endedWithWarning" | "cancelled";

type LabInterviewDebugFact = {
  label: string;
  value: string;
};

type LabInterviewNotice = {
  severity: "warning";
  text: string;
};

/**
 * Runtime's accepted Conversation state (`runtime.conversation_state`): while live, the design's
 * step label, such as `conversation`, and the time limit; in the closing, whether it speaks a
 * farewell, and its cutoff.
 */
export type LabConversationState = Readonly<
  | { phase: "live"; step: string; deadlineAt: number | null }
  | { phase: "closing"; farewell: boolean; deadlineAt: number | null }
>;

/** What the Lab page shows of the Conversation state: the live step, or `closing`. */
export function labConversationLabel(conversation: LabConversationState): string {
  return conversation.phase === "live" ? conversation.step : "closing";
}

type LabInterviewStatusBase = {
  conversation?: LabConversationState;
  label: string;
  detail: string;
  debugFacts?: LabInterviewDebugFact[];
  notice?: LabInterviewNotice;
};

export type LabInterviewStatus =
  | (LabInterviewStatusBase & {
      phase: "setup";
    })
  | (LabInterviewStatusBase & {
      phase: "live";
    })
  | (LabInterviewStatusBase & {
      phase: "ending";
    })
  | (LabInterviewStatusBase & {
      phase: "ended";
      endStatus: LabInterviewEndStatus;
      transcriptWarning?: LabInterviewTranscriptWarning;
    })
  | (LabInterviewStatusBase & {
      phase: "failed";
      failureKind: "setup" | "ending" | "runtime";
      errorText?: string;
      /** The code Lab or Runtime refused the Start with, such as `missing_credentials:<NAME>`. */
      startRefusal?: string;
    });

export type LabInterviewEndResult = {
  runId: string;
  endedAt: number;
  endStatus: LabInterviewEndStatus;
  transcriptEvidence: LabInterviewTranscriptEvidence;
  debugText?: string;
  terminalResult?: import("../../browser/runtimeTerminalResult").RuntimeTerminalResult;
};

type LabInterviewStatusListener = (status: LabInterviewStatus) => void;

export type LabInterviewSession = {
  handle: LabInterviewRunIdentity;
  getStatus: () => LabInterviewStatus;
  subscribe: (listener: LabInterviewStatusListener) => () => void;
  complete: (endReason: LabRunEndReason) => Promise<LabInterviewEndResult>;
  cancel: (reason?: string) => Promise<LabInterviewEndResult | void>;
  getTranscriptEvidence: () => LabInterviewTranscriptEvidence;
};

/**
 * A Lab client, which starts with its own config, as the Realtime client does, and with a
 * pre-built input only when it takes one (`AgentInput`).
 */
export type LabInterviewClient<
  Config extends LabInterviewConfig = LabInterviewConfig,
  AgentInput extends LabOpaqueAgentInput = never,
> = {
  start: (request: LabInterviewStartRequest<Config, AgentInput>) => Promise<LabInterviewSession>;
};

export type LabInterviewStatusChannel = {
  getStatus: () => LabInterviewStatus;
  subscribe: (listener: LabInterviewStatusListener) => () => void;
  notify: (status: LabInterviewStatus) => void;
};

export function createLabInterviewStatusChannel(
  initialStatus: LabInterviewStatus,
): LabInterviewStatusChannel {
  let currentStatus = initialStatus;
  const listeners = new Set<LabInterviewStatusListener>();

  return {
    getStatus() {
      return currentStatus;
    },

    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },

    notify(status) {
      currentStatus = status;

      for (const listener of listeners) {
        listener(status);
      }
    },
  };
}
