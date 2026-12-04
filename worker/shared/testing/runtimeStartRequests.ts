import type { ConversationSelection } from "../contracts/conversationSelection.ts";
import type { RuntimeConnectionExchange } from "../contracts/runtimeConnection.ts";
import type { RuntimeDeliveryTarget } from "../contracts/runtimeDelivery.ts";
import {
  parseInterviewExecution,
  parseRuntimeStartRequest,
  type ExecutionSettings,
  type InterviewExecution,
  type RuntimeDiagnosticsContext,
  type RuntimeInterruption,
  type RuntimeLanguage,
  type RuntimeReasoningEffort,
  type RuntimeStartRequest,
} from "../contracts/runtimeStart.ts";

/** What an application's Start names: it sends no Lab-only setting. */
export type ApplicationRuntimeStartInput = Readonly<{
  runId: string;
  selection: ConversationSelection;
  profile: string;
  connection: RuntimeConnectionExchange;
  agentInput: InterviewExecution["agentInput"];
  createdAt?: number;
  startupExpiresAt: number;
  reasoningEffort?: RuntimeReasoningEffort | null;
  deliveryTarget?: RuntimeDeliveryTarget;
  diagnosticsContext?: RuntimeDiagnosticsContext;
}>;

/** What Lab's Start names: an application's, with its execution settings, interruption and language. */
export type LabRuntimeStartInput = ApplicationRuntimeStartInput &
  Readonly<{
    executionSettings?: ExecutionSettings;
    interruption?: RuntimeInterruption;
    language?: RuntimeLanguage;
  }>;

/** The execution carrying `agentInput`, read as the Start's ingress reads it. */
export function buildConfiguredInterviewExecution(
  input: Readonly<{ agentInput: InterviewExecution["agentInput"] }>,
): InterviewExecution {
  const parsed = parseInterviewExecution({ agentInput: input.agentInput });

  if (parsed === null) throw new Error("invalid_configured_interview");

  return parsed;
}

/** An application's Start, as the Start's ingress accepts it; a refused one throws its error. */
export function buildApplicationRuntimeStartRequest(
  input: ApplicationRuntimeStartInput,
): RuntimeStartRequest {
  return buildRuntimeStartRequest(input);
}

/** Lab's Start, as the Start's ingress accepts it; a refused one throws its error. */
export function buildLabRuntimeStartRequest(input: LabRuntimeStartInput): RuntimeStartRequest {
  return buildRuntimeStartRequest(input);
}

function buildRuntimeStartRequest(input: LabRuntimeStartInput): RuntimeStartRequest {
  const { agentInput, ...fields } = input;
  const candidate = Object.fromEntries(
    Object.entries({
      ...fields,
      execution: buildConfiguredInterviewExecution({ agentInput }),
    }).filter(([, value]) => value !== undefined),
  );
  const parsed = parseRuntimeStartRequest(candidate);

  if (!parsed.ok) throw new Error(parsed.error);

  return parsed.value;
}
