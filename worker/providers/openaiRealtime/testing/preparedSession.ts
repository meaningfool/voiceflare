import type { PreparedModelSession, RealtimeSessionSettings } from "../preparedModelSession.ts";

/** What the model is given in a call session: its instructions, the operational ones, its tools. */
export type PreparedConversationNode = Pick<
  PreparedModelSession,
  "instructions" | "operationalInstructions" | "tools"
>;

/**
 * A call session for a driver test: `content` under `settings`, as the Realtime execution
 * composes its call session (`runtime-core/executions/realtime/driver.ts`).
 */
export function preparedSession(
  runId: string,
  content: PreparedConversationNode,
  settings: RealtimeSessionSettings,
): PreparedModelSession {
  return {
    runId,
    model: settings.model,
    instructions: content.instructions,
    operationalInstructions: content.operationalInstructions,
    reasoning: settings.reasoning,
    outputModalities: settings.outputModalities,
    tools: content.tools,
    toolChoice: settings.toolChoice,
    maxOutputTokens: settings.maxOutputTokens,
    truncation: settings.truncation,
    inputAudio: settings.inputAudio,
    outputAudio: settings.outputAudio,
    include: settings.include,
    tracing: settings.tracing,
  };
}
