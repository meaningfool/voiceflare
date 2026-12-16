/**
 * Cerebras's Chat Completions messages, as Cascade writes and reads them: a reply's request body,
 * with the instructions as written as its first `system` message, the conversation so far, an
 * empty user turn while the participant has said nothing (qwen refuses a request with none), the
 * view's tools by name and description, the session's reasoning effort, `none` included, and an
 * output cap that scales with it; and each streamed chunk's text, whole tool calls, finish reason
 * and usage, or the `[DONE]` marker. Cerebras's chunks evolve independently of Runtime: the reader
 * accepts these shapes, ignores the fields it does not read, and refuses anything else.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: none
 */
import { Option, Schema } from "effect";
import type { CerebrasReasoningEffort, CerebrasSettings } from "./settings.ts";

/** The output cap of a reply at each reasoning effort, in tokens. */
const cerebrasOutputTokenCaps: Readonly<Record<CerebrasReasoningEffort, number>> = Object.freeze({
  none: 1_024,
  low: 1_024,
  medium: 2_048,
  high: 4_096,
});

/** One turn of the conversation so far: the agent's words, or the participant's. */
type ConversationTurn = Readonly<{ role: "agent" | "participant"; text: string }>;

/** One reply's request: the instructions as written, the conversation so far and the tools. */
export type LanguageModelRequest = Readonly<{
  instructions: string;
  history: readonly ConversationTurn[];
  tools: readonly Readonly<{ name: string; description: string }>[];
}>;

type ChatMessage = Readonly<{ role: "system" | "assistant" | "user"; content: string }>;

/** The request body a reply sends. */
export function cerebrasRequestBody(settings: CerebrasSettings, request: LanguageModelRequest) {
  const history = request.history.map((turn): ChatMessage => ({
    role: turn.role === "agent" ? "assistant" : "user",
    content: turn.text,
  }));

  const opening = request.history.every((turn) => turn.role !== "participant");

  const messages: readonly ChatMessage[] = [
    { role: "system", content: request.instructions },
    ...history,
    ...(opening ? [{ role: "user" as const, content: "" }] : []),
  ];

  const tools = request.tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: { type: "object", properties: {} },
    },
  }));

  return {
    model: settings.model,
    stream: true,
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    reasoning_effort: settings.reasoningEffort,
    max_completion_tokens: cerebrasOutputTokenCaps[settings.reasoningEffort],
  };
}

const tokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const nullishText = Schema.optional(Schema.NullOr(Schema.String));

/** A `chat.completion.chunk`, with the fields the adapter reads. */
const CompletionChunk = Schema.Struct({
  model: Schema.NonEmptyString,
  choices: Schema.Array(
    Schema.Struct({
      delta: Schema.optional(
        Schema.Struct({
          content: nullishText,
          reasoning: nullishText,
          tool_calls: Schema.optional(
            Schema.NullOr(
              Schema.Array(
                Schema.Struct({
                  id: Schema.NonEmptyString,
                  function: Schema.Struct({ name: Schema.NonEmptyString }),
                }),
              ),
            ),
          ),
        }),
      ),
      finish_reason: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
    }),
  ),
  usage: Schema.optional(
    Schema.NullOr(Schema.Struct({ prompt_tokens: tokenCount, completion_tokens: tokenCount })),
  ),
});

const decodeStreamData = Schema.decodeUnknownOption(
  Schema.Union([Schema.Literal("[DONE]"), Schema.fromJsonString(CompletionChunk)]),
);

/** One streamed event's data as the adapter reads it, or the stream's end marker. */
export type CompletionData =
  | Readonly<{
      kind: "chunk";
      model: string;
      content: string;
      toolCalls: readonly Readonly<{ callId: string; name: string }>[];
      finishReason: string | null;
      usage: Readonly<{ inputTokens: number; outputTokens: number }> | null;
    }>
  | Readonly<{ kind: "done" }>;

/**
 * One streamed event's data, read once: a chunk, of whose choices only the first is read, the
 * adapter asking for one, or `[DONE]`; null for anything else. Each tool call arrives whole in its
 * chunk.
 */
export function readCompletionData(data: string): CompletionData | null {
  return Option.getOrNull(
    Option.map(decodeStreamData(data), (decoded): CompletionData => {
      if (decoded === "[DONE]") return { kind: "done" };
      const [choice] = decoded.choices;

      return {
        kind: "chunk",
        model: decoded.model,
        content: choice?.delta?.content ?? "",
        toolCalls: (choice?.delta?.tool_calls ?? []).map((call) => ({
          callId: call.id,
          name: call.function.name,
        })),
        finishReason: choice?.finish_reason ?? null,
        usage:
          decoded.usage === null || decoded.usage === undefined
            ? null
            : {
                inputTokens: decoded.usage.prompt_tokens,
                outputTokens: decoded.usage.completion_tokens,
              },
      };
    }),
  );
}
