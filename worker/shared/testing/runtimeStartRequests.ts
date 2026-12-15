import type { ConversationSelection } from "../contracts/conversationSelection.ts";
import type { RuntimeConnectionExchange } from "../contracts/runtimeConnection.ts";
import type { RuntimeDeliveryTarget } from "../contracts/runtimeDelivery.ts";
import {
  parseRuntimeStartRequest,
  type RuntimeStartExecution,
  type RuntimeDiagnosticsContext,
  type RuntimeStartRequest,
} from "../contracts/runtimeStart.ts";

/**
 * What a Start names, Lab's or an application's alike: its execution settings and language
 * always, its interruption setting when it chooses one.
 */
export type RuntimeStartInput = Readonly<{
  runId: string;
  selection: ConversationSelection;
  profile: string;
  connection: RuntimeConnectionExchange;
  agentInput: RuntimeStartExecution["agentInput"];
  createdAt?: number;
  startupExpiresAt: number;
  executionSettings: RuntimeStartRequest["executionSettings"];
  interruption?: RuntimeStartRequest["interruption"];
  language: string;
  deliveryTarget?: RuntimeDeliveryTarget;
  diagnosticsContext?: RuntimeDiagnosticsContext;
}>;

/** A Start, as the Start's ingress accepts it; a refused one throws its error. */
export function buildRuntimeStartRequest(input: RuntimeStartInput): RuntimeStartRequest {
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
