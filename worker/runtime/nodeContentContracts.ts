/** A tool call as the provider reports it to the host's executions. */
export type ConversationToolInvocation = Readonly<{
  toolName: string;
  arguments?: unknown;
  callId?: string;
  itemId?: string;
  responseId?: string;
  type?: string;
}>;
