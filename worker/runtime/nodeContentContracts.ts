/**
 * What a provider connection gives its model, as the interview host's executions prepare it:
 * the instructions, the tools, and a tool call as the provider reports it. The rest of package
 * 7's node contracts went with its runtime (#1080).
 */
export type PreparedInstructions =
  | Readonly<{ kind: "literal"; text: string }>
  | Readonly<{
      kind: "provider_prompt";
      prompt: Readonly<{
        id: string;
        version?: string;
        variables?: Readonly<Record<string, string | number | boolean>>;
      }>;
    }>;

export type PreparedTool = Readonly<{
  type: "function";
  name: string;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
}>;

export type ConversationToolInvocation = Readonly<{
  toolName: string;
  arguments?: unknown;
  callId?: string;
  itemId?: string;
  responseId?: string;
  type?: string;
}>;

export type PreparedConversationNode = Readonly<{
  instructions: PreparedInstructions;
  operationalInstructions: string;
  tools: readonly PreparedTool[];
}>;
