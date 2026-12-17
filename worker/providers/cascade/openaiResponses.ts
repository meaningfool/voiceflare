/**
 * OpenAI Responses (`https://api.openai.com/v1/responses`) as Cascade's language model. Each reply
 * is one streamed request, written as `openaiResponsesWire.ts` says, sent with Effect's fetch
 * client (`providerHttpClient.ts`), which aborts it when the reply's stream ends or is
 * interrupted, so a cancelled reply stops at OpenAI too.
 *
 * - The streamed events are server-sent events: each text delta, each completed function call,
 *   and the completed response's model and tokens, until the response's end. A failed or
 *   incomplete response, or the stream's error, fails the reply with OpenAI's code, and so does a
 *   stream that closes before its end.
 * - A refused request fails the reply with its status at once: Cascade asks no reply again.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: OpenAI's Responses API.
 */
import { Effect, Predicate, Redacted, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  LanguageModelFailed,
  sseData,
  type LanguageModelEvent,
  type LanguageModelRequest,
} from "./languageModel.ts";
import { openaiRequestBody, readResponseData, type ResponseData } from "./openaiResponsesWire.ts";
import type { OpenaiSettings } from "./settings.ts";

const openaiResponsesUrl = "https://api.openai.com/v1/responses";

/** A response's streamed events, as Cascade's model events. */
function responseEvents(
  response: HttpClientResponse.HttpClientResponse,
): Stream.Stream<LanguageModelEvent, LanguageModelFailed> {
  let completed = false;

  const read = (data: ResponseData): readonly LanguageModelEvent[] | LanguageModelFailed => {
    switch (data.kind) {
      case "text":
        return data.text === "" ? [] : [{ kind: "text", text: data.text }];
      case "tool_call":
        return [{ kind: "tool_call", callId: data.callId, name: data.name }];
      case "completed":
        completed = true;

        return data.usage === null ? [] : [{ kind: "usage", model: data.model, ...data.usage }];
      case "failed":
        return new LanguageModelFailed({ code: data.code });
      case "ignored":
        return [];
    }
  };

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
    Stream.mapEffect((text) => {
      const data = readResponseData(text);

      if (data === null)
        return Effect.fail(new LanguageModelFailed({ code: "openai_event_unreadable" }));
      const outcome = read(data);

      return outcome instanceof LanguageModelFailed
        ? Effect.fail(outcome)
        : Effect.succeed(outcome);
    }),
    // The response's end ends the stream; nothing after it is read.
    Stream.takeUntil(() => completed),
    Stream.flatMap((read) => Stream.fromIterable(read)),
  );

  // A stream that closes before the response's end did not complete.
  return Stream.concat(
    events,
    Stream.suspend(() =>
      completed
        ? Stream.empty
        : Stream.fail(new LanguageModelFailed({ code: "openai_stream_closed" })),
    ),
  );
}

/** Streams one reply from OpenAI with `client`: its text, tool calls and usage, in order. */
export function openaiReply(
  client: HttpClient.HttpClient,
  input: Readonly<{
    apiKey: Redacted.Redacted<string>;
    settings: OpenaiSettings;
    request: LanguageModelRequest;
  }>,
): Stream.Stream<LanguageModelEvent, LanguageModelFailed> {
  const request = HttpClientRequest.post(openaiResponsesUrl).pipe(
    HttpClientRequest.setHeaders({
      Authorization: `Bearer ${Redacted.value(input.apiKey)}`,
      Accept: "text/event-stream",
    }),
    HttpClientRequest.bodyText(
      JSON.stringify(openaiRequestBody(input.settings, input.request)),
      "application/json",
    ),
  );

  return Stream.unwrap(
    // The request lives as long as the reply's stream: ending or interrupting it aborts it.
    HttpClient.withScope(client)
      .execute(request)
      .pipe(
        Effect.mapBoth({
          onFailure: () => new LanguageModelFailed({ code: "openai_transport_failed" }),
          onSuccess: (response) =>
            response.status >= 200 && response.status < 300
              ? responseEvents(response)
              : Stream.fail(
                  new LanguageModelFailed({ code: `openai_http_${String(response.status)}` }),
                ),
        }),
      ),
  );
}
