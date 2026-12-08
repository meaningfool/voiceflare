import type { ConversationSelection } from "../contracts/conversationSelection.ts";
import type { RuntimeConnectionExchange } from "../contracts/runtimeConnection.ts";
import type { RuntimeDeliveryTarget } from "../contracts/runtimeDelivery.ts";
import {
  parseRuntimeStartRequest,
  type RuntimeStartExecution,
  type RuntimeDiagnosticsContext,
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
  agentInput: RuntimeStartExecution["agentInput"];
  createdAt?: number;
  startupExpiresAt: number;
  reasoningEffort?: RuntimeReasoningEffort | null;
  deliveryTarget?: RuntimeDeliveryTarget;
  diagnosticsContext?: RuntimeDiagnosticsContext;
}>;

/** What Lab's Start names: an application's, with its execution settings, interruption and language. */
export type LabRuntimeStartInput = ApplicationRuntimeStartInput &
  Readonly<{
    executionSettings?: RuntimeStartRequest["executionSettings"];
    interruption?: RuntimeStartRequest["interruption"];
    language?: RuntimeLanguage;
  }>;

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
      execution: { agentInput },
    }).filter(([, value]) => value !== undefined),
  );
  const parsed = parseRuntimeStartRequest(candidate);

  if (!parsed.ok) throw new Error(parsed.error);

  return parsed.value;
}
