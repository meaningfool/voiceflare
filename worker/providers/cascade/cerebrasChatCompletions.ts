/**
 * Cerebras Chat Completions (`https://api.cerebras.ai/v1/chat/completions`) as Cascade's language
 * model. Each reply is one streamed request, sent with Effect's fetch client
 * (`providerHttpClient.ts`), which aborts it when the reply's stream ends or is interrupted, so a
 * cancelled reply stops at Cerebras too.
 *
 * - The request carries the instructions, as written, as its first `system` message, then the
 *   conversation so far, the agent's words as the assistant's and the participant's as the
 *   user's. qwen refuses a request with no user message, so while the participant has said
 *   nothing an empty one follows. The view's tools are offered by name and description, taking no
 *   argument; a request without tools sends no `tools`.
 * - `reasoning_effort` is the session's, `none` included: left out, the model would reason. The
 *   output cap scales with it (`cerebrasOutputTokenCaps`): without one, Cerebras reserves about
 *   17,000 tokens of the account's per-minute quota for each request.
 * - The streamed chunks are server-sent events: each chunk's text, with the blank lines reasoning
 *   leaves before it trimmed, each whole tool call, the finish reason and the last chunk's usage,
 *   until `[DONE]`. A finish other than `stop` or `tool_calls`, such as reaching the cap, fails the
 *   reply, and so does a stream that closes before `[DONE]`.
 * - A `429` refused with `queue_exceeded` is Cerebras's capacity, not the account's quota: it is
 *   asked again after 500 ms, 1 s, 2 s and 4 s, each retry reported. Any other refusal or failed
 *   status fails the reply at once.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: Cerebras's Chat Completions API.
 */
import { Data, Duration, Effect, Option, Predicate, Schema, type Scope, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { CerebrasReasoningEffort, CerebrasSettings } from "./settings.ts";

export const cerebrasChatCompletionsUrl = "https://api.cerebras.ai/v1/chat/completions";

/** The output cap of a reply at each reasoning effort, in tokens. */
export const cerebrasOutputTokenCaps: Readonly<Record<CerebrasReasoningEffort, number>> =
  Object.freeze({ none: 1_024, low: 1_024, medium: 2_048, high: 4_096 });

/** The waits before each retry of a `queue_exceeded` refusal: four retries at most. */
export const cerebrasQueueRetryWaits = Object.freeze([
  Duration.millis(500),
  Duration.seconds(1),
  Duration.seconds(2),
  Duration.seconds(4),
]);

/** One turn of the conversation so far: the agent's words, or the participant's. */
export type ConversationTurn = Readonly<{ role: "agent" | "participant"; text: string }>;

/** One reply's request: the instructions as written, the conversation so far and the tools. */
export type LanguageModelRequest = Readonly<{
  instructions: string;
  history: readonly ConversationTurn[];
  tools: readonly Readonly<{ name: string; description: string }>[];
}>;

/** One event of a streamed reply, in the order Cerebras produced it. */
export type LanguageModelEvent =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "tool_call"; callId: string; name: string }>
  /** Cerebras's account of the reply, at its end: the model that answered and its tokens. */
  | Readonly<{ kind: "usage"; model: string; inputTokens: number; outputTokens: number }>
  /** An attempt Cerebras refused for capacity, asked again after `waitMs`. */
  | Readonly<{ kind: "retry"; refusal: string; attempt: number; waitMs: number }>;

/** The reply failed; its code names Cerebras's failure. */
export class LanguageModelFailed extends Data.TaggedError("LanguageModelFailed")<{
  code: string;
}> {}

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

const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.NonEmptyString })),
);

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

/** A response's streamed events, as Cascade's model events. */
function completionEvents(
  response: HttpClientResponse.HttpClientResponse,
): Stream.Stream<LanguageModelEvent, LanguageModelFailed> {
  /** Whether the reply's text started: before it, the blank lines reasoning leaves are trimmed. */
  let speaking = false;
  let finished = false;
  let done = false;
  let usage: Extract<LanguageModelEvent, { kind: "usage" }> | null = null;

  const read = (data: CompletionData): readonly LanguageModelEvent[] | LanguageModelFailed => {
    if (data.kind === "done") {
      if (!finished) return new LanguageModelFailed({ code: "cerebras_stream_closed" });
      done = true;

      return usage === null ? [] : [usage];
    }

    const events: LanguageModelEvent[] = [];
    const text = speaking ? data.content : data.content.replace(/^\s+/u, "");

    if (text !== "") {
      speaking = true;
      events.push({ kind: "text", text });
    }

    for (const call of data.toolCalls) events.push({ kind: "tool_call", ...call });

    if (data.usage !== null) usage = { kind: "usage", model: data.model, ...data.usage };

    if (data.finishReason !== null) {
      if (data.finishReason !== "stop" && data.finishReason !== "tool_calls")
        return new LanguageModelFailed({ code: `cerebras_incomplete_${data.finishReason}` });
      finished = true;
    }

    return events;
  };

  const events = response.stream.pipe(
    // A success without a body is a failed status, as an error without one is.
    Stream.mapError(
      (error) =>
        new LanguageModelFailed({
          code: Predicate.isTagged(error.reason, "EmptyBodyError")
            ? `cerebras_http_${String(response.status)}`
            : "cerebras_stream_failed",
        }),
    ),
    Stream.decodeText,
    Stream.splitLines,
    sseData,
    Stream.mapEffect((text) => {
      const data = readCompletionData(text);

      if (data === null)
        return Effect.fail(new LanguageModelFailed({ code: "cerebras_event_unreadable" }));
      const outcome = read(data);

      return outcome instanceof LanguageModelFailed
        ? Effect.fail(outcome)
        : Effect.succeed(outcome);
    }),
    // The end marker ends the response; nothing after it is read.
    Stream.takeUntil(() => done),
    Stream.flatMap((read) => Stream.fromIterable(read)),
  );

  // A stream that closes before its end marker did not complete.
  return Stream.concat(
    events,
    Stream.suspend(() =>
      done
        ? Stream.empty
        : Stream.fail(new LanguageModelFailed({ code: "cerebras_stream_closed" })),
    ),
  );
}

/** One attempt's outcome: its events, or Cerebras's capacity refusal and the wait before the next. */
class QueueRefused extends Data.TaggedError("QueueRefused")<{
  readonly attempt: number;
  readonly wait: Duration.Duration;
}> {}

/**
 * Streams one reply from Cerebras with `client`: its text, tool calls and usage, in order; a
 * capacity refusal is asked again after its wait, while waits remain.
 */
export function cerebrasReply(
  client: HttpClient.HttpClient,
  input: Readonly<{ apiKey: string; settings: CerebrasSettings; request: LanguageModelRequest }>,
): Stream.Stream<LanguageModelEvent, LanguageModelFailed> {
  const request = HttpClientRequest.post(cerebrasChatCompletionsUrl).pipe(
    HttpClientRequest.setHeaders({
      Authorization: `Bearer ${input.apiKey}`,
      Accept: "text/event-stream",
    }),
    HttpClientRequest.bodyText(
      JSON.stringify(cerebrasRequestBody(input.settings, input.request)),
      "application/json",
    ),
  );

  const attempt = (sent: number): Stream.Stream<LanguageModelEvent, LanguageModelFailed> =>
    Stream.unwrap(
      Effect.gen(function* (): Effect.fn.Return<
        Stream.Stream<LanguageModelEvent, LanguageModelFailed | QueueRefused>,
        LanguageModelFailed,
        Scope.Scope
      > {
        const response = yield* HttpClient.withScope(client)
          .execute(request)
          .pipe(
            Effect.mapError(() => new LanguageModelFailed({ code: "cerebras_transport_failed" })),
          );

        if (response.status >= 200 && response.status < 300) return completionEvents(response);
        const code = `cerebras_http_${String(response.status)}`;

        if (response.status !== 429) return Stream.fail(new LanguageModelFailed({ code }));
        const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        const reason = Option.match(decodeErrorBody(body), {
          onNone: () => "unknown",
          onSome: (refusal) => refusal.code,
        });
        const wait = cerebrasQueueRetryWaits[sent - 1];

        if (reason !== "queue_exceeded" || wait === undefined)
          return Stream.fail(new LanguageModelFailed({ code: `${code}_${reason}` }));

        return Stream.fail(new QueueRefused({ attempt: sent, wait }));
      }),
    ).pipe(
      // A refused request produced no output, so asking again after the wait duplicates nothing.
      Stream.catchTag("QueueRefused", ({ attempt: refused, wait }) =>
        Stream.concat(
          Stream.succeed<LanguageModelEvent>({
            kind: "retry",
            refusal: "queue_exceeded",
            attempt: refused,
            waitMs: Duration.toMillis(wait),
          }),
          Stream.concat(Stream.drain(Stream.fromEffect(Effect.sleep(wait))), attempt(sent + 1)),
        ),
      ),
    );

  return Stream.suspend(() => attempt(1));
}
