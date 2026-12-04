import { Deferred, Effect, Layer, Option, Predicate, Schema, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import {
  CascadeLanguageModel,
  LanguageModelFailed,
  type LanguageModelEvent,
  type LanguageModelRequest,
  type PreparedToolChoice,
} from "./adapters.ts";
import type { CascadeAdapterOptions, CascadeProviderDeclaration } from "./providerDeclaration.ts";
import { providerHttpClient } from "../providerHttpClient.ts";
import { providerDecoded, type ProviderDecoded } from "./providerJson.ts";
import { modelAnswerStartTimeLimit } from "./providerTimeLimits.ts";
import type { ReasoningEffort } from "../../runtime/nativeContracts.ts";
import type { PreparedInstructions } from "../../runtime/nodeContentContracts.ts";

type ProviderPromptReference = Extract<PreparedInstructions, { kind: "provider_prompt" }>["prompt"];

/**
 * The OpenAI Responses adapter of the Cascade language-model contract. Each request streams,
 * is not stored at OpenAI, and carries the caller's instructions and tools verbatim. The
 * adapter runs the model of the session's provider settings, with reasoning off unless the
 * caller's request sets an effort.
 */
export const openAiResponsesUrl = "https://api.openai.com/v1/responses";

/** OpenAI Responses models Cascade may run on; the first is the one it always ran. */
export const openAiResponsesModels = Object.freeze(["gpt-5.4-mini-2026-03-17"] as const);

const settingFields = { model: Schema.Literals(openAiResponsesModels) };
const provider = Schema.Literal("openai");

/** The OpenAI Responses settings a Start may give, beside `provider`; each may be left out. */
export const openAiResponsesGivenSettings = Schema.Struct({
  model: Schema.optionalKey(settingFields.model),
  provider,
});

/** The OpenAI Responses settings a session uses, every one decided. */
export const openAiResponsesSettings = Schema.Struct({ provider, ...settingFields });

export type OpenAiResponsesSettings = typeof openAiResponsesSettings.Type;

type ResponsesInputMessage = { role: "developer" | "assistant" | "user"; content: string };

/** The Responses request fields the adapter sends. */
type ResponsesRequestBody = {
  model: string;
  stream: true;
  store: false;
  input: ResponsesInputMessage[];
  prompt?: ProviderPromptReference;
  instructions?: string;
  tools?: {
    type: "function";
    name: string;
    description: string;
    parameters: Readonly<Record<string, unknown>>;
    strict: false;
  }[];
  tool_choice?: PreparedToolChoice;
  reasoning: { effort: ReasoningEffort };
  max_output_tokens?: number;
};

/**
 * The request body. A literal prompt is the response's first input item, as a developer
 * message, because Responses requires an input and the opening has no history yet; a provider
 * prompt is referenced, with its operational instructions as the request's instructions. The
 * conversation history follows, and `store: false` keeps it out of OpenAI's storage. A request
 * without tools sends no `tools`, and one without a tool choice no `tool_choice`.
 */
export function openAiResponsesRequestBody(
  model: string,
  request: LanguageModelRequest,
): ResponsesRequestBody {
  const instructions = request.instructions;

  const body: ResponsesRequestBody = {
    model,
    stream: true,
    store: false,
    input: [],
    reasoning: { effort: request.reasoning?.effort ?? "none" },
  };

  if (request.tools.length > 0)
    body.tools = request.tools.map((tool) => ({
      type: tool.type,
      name: tool.name,
      description: tool.description,
      parameters: structuredClone(tool.parameters),
      // The caller's parameter schema is used as written, not rewritten for strict mode.
      strict: false,
    }));

  if (request.toolChoice !== null) body.tool_choice = structuredClone(request.toolChoice);

  // The conversation so far, in order: the interviewer's generated text as the assistant's
  // messages and each participant transcript as the user's, each verbatim.
  const history = request.history.map((turn): ResponsesInputMessage => ({
    role: turn.role === "interviewer" ? "assistant" : "user",
    content: turn.text,
  }));

  if (instructions.kind === "literal")
    body.input = [{ role: "developer", content: instructions.text }, ...history];
  else {
    body.input = history;
    body.prompt = structuredClone(instructions.prompt);

    if (request.operationalInstructions.length > 0)
      body.instructions = request.operationalInstructions;
  }

  if (request.maxOutputTokens !== "inf") body.max_output_tokens = request.maxOutputTokens;

  return body;
}

/** The model that answered a completed response, and the tokens OpenAI counted for it. */
type ResponseUsage = Readonly<{ model: string; inputTokens: number; outputTokens: number }>;

const tokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** One server-sent event of a streamed response, as the adapter uses it. */
type ResponseStreamEvent =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "tool_call"; callId: string; name: string; arguments: string }>
  | Readonly<{ kind: "output_item"; itemType: string; characters: number | null }>
  | Readonly<{ kind: "completed"; usage: ResponseUsage | null }>
  | Readonly<{ kind: "failed"; code: string }>
  | Readonly<{ kind: "ignored" }>;

const code = (value: string | null | undefined, fallback: string) =>
  value === null || value === undefined || value.length === 0 ? fallback : value;

const terminalOrTextTypes = [
  "response.output_text.delta",
  "response.completed",
  "response.failed",
  "response.incomplete",
  "error",
];

/** An OpenAI event's JSON text, read as one of the shapes the adapter reads. */
const responseEvent = <
  const Fields extends Readonly<Record<string, Schema.Codec<unknown, unknown>>>,
>(
  fields: Fields,
) => Schema.fromJsonString(Schema.Struct(fields));

const decodeTextDelta = Schema.decodeUnknownOption(
  responseEvent({
    type: Schema.Literal("response.output_text.delta"),
    delta: Schema.String,
  }),
);

const decodeFunctionCall = Schema.decodeUnknownOption(
  responseEvent({
    type: Schema.Literal("response.output_item.done"),
    item: Schema.Struct({
      type: Schema.Literal("function_call"),
      call_id: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
      arguments: Schema.String,
    }),
  }),
);

const decodeMessage = Schema.decodeUnknownOption(
  responseEvent({
    type: Schema.Literal("response.output_item.done"),
    item: Schema.Struct({
      type: Schema.Literal("message"),
      content: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
      ),
    }),
  }),
);

const decodeOtherItem = Schema.decodeUnknownOption(
  responseEvent({
    type: Schema.Literal("response.output_item.done"),
    item: Schema.Struct({
      type: Schema.NonEmptyString.check(Schema.makeFilter((type) => type !== "function_call")),
    }),
  }),
);

const decodeCompleted = Schema.decodeUnknownOption(
  responseEvent({
    type: Schema.Literal("response.completed"),
    response: Schema.Struct({
      model: Schema.NonEmptyString,
      usage: Schema.Struct({ input_tokens: tokenCount, output_tokens: tokenCount }),
    }),
  }),
);

const decodeCompletedWithoutUsage = Schema.decodeUnknownOption(
  responseEvent({ type: Schema.Literal("response.completed") }),
);

const nullableCode = Schema.optional(Schema.NullOr(Schema.String));

const decodeFailed = Schema.decodeUnknownOption(
  responseEvent({
    type: Schema.Literal("response.failed"),
    response: Schema.Struct({
      error: Schema.optional(Schema.NullOr(Schema.Struct({ code: nullableCode }))),
    }),
  }),
);

const decodeIncomplete = Schema.decodeUnknownOption(
  responseEvent({
    type: Schema.Literal("response.incomplete"),
    response: Schema.Struct({
      incomplete_details: Schema.optional(Schema.NullOr(Schema.Struct({ reason: nullableCode }))),
    }),
  }),
);

const decodeStreamError = Schema.decodeUnknownOption(
  responseEvent({
    type: Schema.Literal("error"),
    code: nullableCode,
    error: Schema.optional(Schema.NullOr(Schema.Struct({ code: nullableCode }))),
  }),
);

const decodeOtherEvent = Schema.decodeUnknownOption(
  responseEvent({
    type: Schema.String,
    item: Schema.optional(Schema.Struct({ type: Schema.Unknown })),
  }),
);

/**
 * OpenAI's streamed response events, which evolve independently of Runtime. The adapter
 * reads text deltas, completed function calls and the terminal outcome, with the completed
 * response's model and token usage when it reports them. Every completed output item is also
 * read as evidence: its type, and a message's text length. Partial function-call arguments
 * acquire no authority and, like every other event type, are ignored.
 *
 * Each shape below is tried in its order and mapped to its owned meaning. A text, terminal or
 * completed function-call event whose shape no shape before the last accepts is not ignored: it
 * is undecodable.
 */
export function decodeResponseStreamEvent(data: unknown): ProviderDecoded<ResponseStreamEvent> {
  const decoded = Option.map(decodeTextDelta(data), ({ delta }): ResponseStreamEvent => ({
    kind: "text",
    text: delta,
  })).pipe(
    Option.orElse(() =>
      Option.map(decodeFunctionCall(data), ({ item }): ResponseStreamEvent => ({
        kind: "tool_call",
        callId: item.call_id,
        name: item.name,
        arguments: item.arguments,
      })),
    ),
    // A completed message reports the length of its text, which its deltas already delivered.
    Option.orElse(() =>
      Option.map(decodeMessage(data), ({ item }): ResponseStreamEvent => ({
        kind: "output_item",
        itemType: "message",
        characters: item.content
          .filter((part) => part.type === "output_text")
          .reduce((total, part) => total + (part.text?.length ?? 0), 0),
      })),
    ),
    // Any other completed item, such as reasoning, reports only its type.
    Option.orElse(() =>
      Option.map(decodeOtherItem(data), ({ item }): ResponseStreamEvent => ({
        kind: "output_item",
        itemType: item.type,
        characters: null,
      })),
    ),
    Option.orElse(() =>
      Option.map(decodeCompleted(data), ({ response }): ResponseStreamEvent => ({
        kind: "completed",
        usage: {
          model: response.model,
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        },
      })),
    ),
    // A completed response without a usable usage account still completes; its usage is unknown.
    Option.orElse(() =>
      Option.map(decodeCompletedWithoutUsage(data), (): ResponseStreamEvent => ({
        kind: "completed",
        usage: null,
      })),
    ),
    Option.orElse(() =>
      Option.map(decodeFailed(data), ({ response }): ResponseStreamEvent => ({
        kind: "failed",
        code: `openai_response_failed:${code(response.error?.code, "unknown")}`,
      })),
    ),
    Option.orElse(() =>
      Option.map(decodeIncomplete(data), ({ response }): ResponseStreamEvent => ({
        kind: "failed",
        code: `openai_response_incomplete:${code(response.incomplete_details?.reason, "unknown")}`,
      })),
    ),
    // The stream's error names its code inside `error`, as an exhausted credit balance does;
    // an older shape names it at the top level.
    Option.orElse(() =>
      Option.map(decodeStreamError(data), (event): ResponseStreamEvent => ({
        kind: "failed",
        code: `openai_stream_error:${code(event.error?.code ?? event.code, "unknown")}`,
      })),
    ),
    // Every other event.
    Option.orElse(() =>
      Option.flatMap(decodeOtherEvent(data), (event) =>
        terminalOrTextTypes.includes(event.type) ||
        (event.type === "response.output_item.done" && event.item?.type === "function_call")
          ? Option.none()
          : Option.some<ResponseStreamEvent>({ kind: "ignored" }),
      ),
    ),
  );

  return providerDecoded(decoded, "openai_stream_event_undecodable");
}

/**
 * Groups the lines of a server-sent event stream into each event's data. A blank line ends an
 * event; only `data:` fields carry payload, joined by newlines.
 */
function sseData<E, R>(lines: Stream.Stream<string, E, R>): Stream.Stream<string, E, R> {
  return lines.pipe(
    Stream.mapAccum(
      (): readonly string[] => [],
      (data, line): readonly [readonly string[], readonly string[]] => {
        if (line === "") return [[], data.length === 0 ? [] : [data.join("\n")]];

        if (!line.startsWith("data:")) return [data, []];
        const value = line.slice(5);

        return [[...data, value.startsWith(" ") ? value.slice(1) : value], []];
      },
    ),
  );
}

/**
 * Fails a response that has not started to answer within its time limit of being sent: its first
 * text, tool call or completed output item. Other server-sent events, such as the response's
 * creation, do not start the answer.
 */
function answerStartedInTime(
  response: Stream.Stream<LanguageModelEvent, LanguageModelFailed>,
): Stream.Stream<LanguageModelEvent, LanguageModelFailed> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();

      const limit = Deferred.await(started).pipe(
        Effect.timeoutOrElse({
          duration: modelAnswerStartTimeLimit,
          orElse: () =>
            Effect.fail(new LanguageModelFailed({ code: "openai_response_start_timeout" })),
        }),
      );

      // The response's end, not the limit's, ends the stream.
      return Stream.merge(
        response.pipe(Stream.tap(() => Deferred.succeed(started, undefined))),
        Stream.drain(Stream.fromEffect(limit)),
        { haltStrategy: "left" },
      );
    }),
  );
}

/**
 * OpenAI Responses as Cascade's language model, chosen with `languageModel.provider: "openai"`.
 * It needs the OpenAI API key, and reports each response's tokens, naming the model that
 * answered.
 */
export const openAiResponsesProvider = Object.freeze({
  provider: "openai",
  defaults: Object.freeze({ provider: "openai", model: "gpt-5.4-mini-2026-03-17" }),
  credentials: ["OPENAI_API_KEY"],
  usage: Object.freeze({ provider: "openai" }),
  adapter: (options, settings) => openAiResponsesLanguageModel(options, settings),
} satisfies CascadeProviderDeclaration<OpenAiResponsesSettings, CascadeLanguageModel>);

function openAiResponsesLanguageModel(
  options: CascadeAdapterOptions,
  { model }: OpenAiResponsesSettings,
): Layer.Layer<CascadeLanguageModel, never, HttpClient.HttpClient> {
  return Layer.effect(
    CascadeLanguageModel,
    Effect.map(providerHttpClient, (client) => {
      return CascadeLanguageModel.of({
        usage: openAiResponsesProvider.usage,
        respond: (modelRequest) =>
          Stream.unwrap(
            Effect.gen(function* () {
              // The request lives as long as the response stream: ending or interrupting the
              // stream aborts it, so a cancelled response stops at the provider too.
              const response = yield* HttpClient.withScope(client)
                .execute(
                  HttpClientRequest.post(openAiResponsesUrl).pipe(
                    HttpClientRequest.setHeaders({
                      Authorization: `Bearer ${options.apiKey}`,
                      Accept: "text/event-stream",
                    }),
                    HttpClientRequest.bodyText(
                      JSON.stringify(openAiResponsesRequestBody(model, modelRequest)),
                      "application/json",
                    ),
                  ),
                )
                .pipe(
                  Effect.mapError(
                    () => new LanguageModelFailed({ code: "openai_transport_failed" }),
                  ),
                );

              // A refused body is released with its request, when the response ends.
              if (response.status < 200 || response.status >= 300)
                return Stream.fail(
                  new LanguageModelFailed({ code: `openai_http_${String(response.status)}` }),
                );

              let completed = false;

              const events = response.stream.pipe(
                // A success without a body is a failed status, as an error without one is.
                Stream.mapError(
                  (error) =>
                    new LanguageModelFailed({
                      code: Predicate.isTagged(error.reason, "EmptyBodyError")
                        ? `openai_http_${String(response.status)}`
                        : "openai_stream_failed",
                    }),
                ),
                Stream.decodeText,
                Stream.splitLines,
                sseData,
                Stream.mapEffect((data) => {
                  const decoded = decodeResponseStreamEvent(data);

                  return decoded.ok
                    ? Effect.succeed(decoded.value)
                    : Effect.fail(new LanguageModelFailed({ code: decoded.error.code }));
                }),
                // The terminal event ends the response; nothing after it is read.
                Stream.takeUntil((event) => {
                  if (event.kind === "completed") completed = true;

                  return completed;
                }),
                Stream.flatMap((event): Stream.Stream<LanguageModelEvent, LanguageModelFailed> => {
                  switch (event.kind) {
                    case "text":
                      return event.text.length === 0 ? Stream.empty : Stream.succeed(event);
                    case "tool_call":
                      // The call is also a completed output item.
                      return Stream.make(
                        { kind: "output_item", itemType: "function_call", characters: null },
                        event,
                      );
                    case "output_item":
                      return Stream.succeed(event);
                    case "failed":
                      return Stream.fail(new LanguageModelFailed({ code: event.code }));
                    case "completed":
                      return event.usage === null
                        ? Stream.empty
                        : Stream.succeed({ kind: "usage", ...event.usage });
                    case "ignored":
                      return Stream.empty;
                  }
                }),
              );

              // A stream that closes before its terminal event did not complete.
              return Stream.concat(
                events,
                Stream.suspend(() =>
                  completed
                    ? Stream.empty
                    : Stream.fail(new LanguageModelFailed({ code: "openai_stream_closed" })),
                ),
              );
            }),
          ).pipe(answerStartedInTime),
      });
    }),
  );
}
