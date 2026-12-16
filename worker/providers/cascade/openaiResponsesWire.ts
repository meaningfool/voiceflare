/**
 * OpenAI Responses' messages, as Cascade writes and reads them
 * (https://platform.openai.com/docs/api-reference/responses): a reply's request body and each
 * streamed event.
 *
 * - The request streams and is not stored at OpenAI (`store: false`). The instructions, as the
 *   caller wrote them, are its first input, a `developer` message: Cascade gives literal
 *   instructions only, never a stored prompt's reference. The conversation so far follows, the
 *   agent's words as the assistant's and the participant's as the user's. The tools the reply is
 *   offered go by name and description, taking no argument; a request without tools, as the
 *   opening's is, sends no `tools`. The reasoning effort is the session's, `none` included, and no
 *   output cap is sent.
 * - Of the streamed events, the adapter reads text deltas, each completed function call and the
 *   response's end, with the model that answered and its tokens: completed, failed, incomplete,
 *   or the stream's `error`. Every other event, and every other completed item, is ignored; one
 *   of these in a shape the adapter cannot read is refused.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: none
 */
import { Option, Schema } from "effect";
import type { LanguageModelRequest } from "./languageModel.ts";
import type { OpenaiSettings } from "./settings.ts";

type InputMessage = Readonly<{ role: "developer" | "assistant" | "user"; content: string }>;

/** The request body a reply sends. */
export function openaiRequestBody(settings: OpenaiSettings, request: LanguageModelRequest) {
  const input: readonly InputMessage[] = [
    { role: "developer", content: request.instructions },
    ...request.history.map((turn): InputMessage => ({
      role: turn.role === "agent" ? "assistant" : "user",
      content: turn.text,
    })),
  ];

  const tools = request.tools.map((tool) => ({
    type: "function" as const,
    name: tool.name,
    description: tool.description,
    parameters: { type: "object", properties: {} },
    strict: false,
  }));

  return {
    model: settings.model,
    stream: true,
    store: false,
    input,
    ...(tools.length > 0 ? { tools } : {}),
    reasoning: { effort: settings.reasoningEffort },
  };
}

const tokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const nullableCode = Schema.optional(Schema.NullOr(Schema.String));

const readType = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
);

const readDelta = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ delta: Schema.String })),
);

const readItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      item: Schema.Union([
        Schema.Struct({
          type: Schema.Literal("function_call"),
          call_id: Schema.NonEmptyString,
          name: Schema.NonEmptyString,
        }),
        // Any other item, such as the message whose text the deltas already gave, or reasoning.
        Schema.Struct({
          type: Schema.String.check(Schema.makeFilter((type) => type !== "function_call")),
        }),
      ]),
    }),
  ),
);

const readCompleted = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      response: Schema.Struct({
        model: Schema.NonEmptyString,
        usage: Schema.optional(
          Schema.NullOr(Schema.Struct({ input_tokens: tokenCount, output_tokens: tokenCount })),
        ),
      }),
    }),
  ),
);

const readFailed = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      response: Schema.Struct({
        error: Schema.optional(Schema.NullOr(Schema.Struct({ code: nullableCode }))),
      }),
    }),
  ),
);

const readIncomplete = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      response: Schema.Struct({
        incomplete_details: Schema.optional(Schema.NullOr(Schema.Struct({ reason: nullableCode }))),
      }),
    }),
  ),
);

// The stream's error names its code inside `error`, or, in an older shape, at its top level.
const readError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: nullableCode,
      error: Schema.optional(Schema.NullOr(Schema.Struct({ code: nullableCode }))),
    }),
  ),
);

/** One streamed event as the adapter reads it. */
export type ResponseData =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "tool_call"; callId: string; name: string }>
  /** The response completed: the model that answered and its tokens, when OpenAI counted them. */
  | Readonly<{
      kind: "completed";
      model: string;
      usage: Readonly<{ inputTokens: number; outputTokens: number }> | null;
    }>
  | Readonly<{ kind: "failed"; code: string }>
  | Readonly<{ kind: "ignored" }>;

const named = (value: string | null | undefined) =>
  value === null || value === undefined || value === "" ? "unknown" : value;

/** One streamed event's data, read once; null for one the adapter cannot read. */
export function readResponseData(data: string): ResponseData | null {
  const type = Option.getOrNull(readType(data))?.type;

  switch (type) {
    case undefined:
      return null;
    case "response.output_text.delta":
      return Option.getOrNull(
        Option.map(readDelta(data), ({ delta }): ResponseData => ({ kind: "text", text: delta })),
      );
    case "response.output_item.done":
      return Option.getOrNull(
        Option.map(readItem(data), ({ item }): ResponseData =>
          "call_id" in item
            ? { kind: "tool_call", callId: item.call_id, name: item.name }
            : { kind: "ignored" },
        ),
      );
    case "response.completed":
      return Option.getOrNull(
        Option.map(readCompleted(data), ({ response }): ResponseData => {
          const usage = response.usage;

          return {
            kind: "completed",
            model: response.model,
            usage:
              usage === null || usage === undefined
                ? null
                : { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens },
          };
        }),
      );
    case "response.failed":
      return Option.getOrNull(
        Option.map(readFailed(data), ({ response }): ResponseData => ({
          kind: "failed",
          code: `openai_failed_${named(response.error?.code)}`,
        })),
      );
    case "response.incomplete":
      return Option.getOrNull(
        Option.map(readIncomplete(data), ({ response }): ResponseData => ({
          kind: "failed",
          code: `openai_incomplete_${named(response.incomplete_details?.reason)}`,
        })),
      );
    case "error":
      return Option.getOrNull(
        Option.map(readError(data), (event): ResponseData => ({
          kind: "failed",
          code: `openai_error_${named(event.error?.code ?? event.code)}`,
        })),
      );
    default:
      return { kind: "ignored" };
  }
}
