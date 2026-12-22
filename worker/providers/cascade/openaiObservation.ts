/**
 * OpenAI Responses (`https://api.openai.com/v1/responses`) as Cascade's decision model: one
 * observation is one request, not streamed and not stored at OpenAI (`store: false`), sent with
 * Effect's fetch client (`providerHttpClient.ts`), which aborts it when the observation is
 * interrupted, so a cancelled observation stops at OpenAI too.
 *
 * - The request carries the evaluation's framing, with the step's instructions and the questions'
 *   descriptions, as its first input, a `developer` message, then the conversation, each run of
 *   the participant's turns joined into one (`decisionModel.ts`). Its answer is strict JSON against
 *   the static schema of the questions asked (`text.format` of type `json_schema`, `strict`), with
 *   no tool, at the reasoning effort the settings name, `none` in v1, which `gpt-5.4-mini` takes as
 *   it does not take `minimal`, and capped at 128 output tokens.
 * - The answer reads from the response: an `incomplete` response, cut at the cap or otherwise, any
 *   other status but `completed`, a refusal among its output, or output text that does not read
 *   against the schema fails the observation for good, as does a refused request. A `429`, a `5xx`
 *   or a request that never reached OpenAI fails it as passing, which the driver may ask again
 *   (`withObservationRetry`).
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: OpenAI's Responses API.
 */
import { Effect, Option, Redacted, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import {
  answerFormatOf,
  decisionTurns,
  DecisionModelFailed,
  evaluationFraming,
  readAnswers,
  transientStatus,
  type AnswerFormat,
  type DecisionModelAnswered,
  type DecisionModelRequest,
} from "./decisionModel.ts";
import type { OpenaiDecisionSettings } from "./settings.ts";

const openaiResponsesUrl = "https://api.openai.com/v1/responses";

/** How many tokens an observation's answer may take: its JSON is a few booleans. */
const openaiObservationTokenCap = 128;

/** An observation's request body. */
function openaiObservationBody(
  settings: OpenaiDecisionSettings,
  request: DecisionModelRequest,
  format: AnswerFormat,
) {
  return {
    model: settings.model,
    store: false,
    input: [
      { role: "developer", content: evaluationFraming(request, format) },
      ...decisionTurns(request.history),
    ],
    text: {
      format: { type: "json_schema", name: format.name, strict: true, schema: format.schema },
    },
    reasoning: { effort: settings.reasoningEffort },
    max_output_tokens: openaiObservationTokenCap,
  };
}

const tokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A message's content part: its text, its refusal, or another the adapter does not read. */
const ContentPart = Schema.Struct({
  type: Schema.String,
  text: Schema.optional(Schema.String),
  refusal: Schema.optional(Schema.String),
});

/** A response, with the fields the adapter reads. */
const Response = Schema.Struct({
  status: Schema.String,
  model: Schema.NonEmptyString,
  output: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      content: Schema.optional(Schema.NullOr(Schema.Array(ContentPart))),
    }),
  ),
  usage: Schema.optional(
    Schema.NullOr(Schema.Struct({ input_tokens: tokenCount, output_tokens: tokenCount })),
  ),
});

const decodeResponse = Schema.decodeUnknownOption(Schema.fromJsonString(Response));

const failed = (code: string) => new DecisionModelFailed({ code, transient: false });

/**
 * A completed request's body as the observation's answer, or why it fails for good: a body that
 * does not read, an incomplete or otherwise unfinished response, a refusal, or output text that
 * does not answer every question asked with a boolean.
 */
function readOpenaiObservation(
  body: string,
  format: AnswerFormat,
): DecisionModelAnswered | DecisionModelFailed {
  const response = Option.getOrNull(decodeResponse(body));

  if (response === null) return failed("openai_observation_unreadable");

  if (response.status === "incomplete") return failed("openai_observation_truncated");

  if (response.status !== "completed")
    return failed(`openai_observation_incomplete_${response.status}`);
  const parts = response.output.flatMap((item) =>
    item.type === "message" ? (item.content ?? []) : [],
  );

  if (parts.some((part) => part.type === "refusal")) return failed("openai_observation_refused");
  const text = parts.flatMap((part) => (part.type === "output_text" ? [part.text ?? ""] : []));
  const answers = readAnswers(text.join(""), format);

  if (answers === null) return failed("openai_observation_malformed");
  const { usage } = response;

  return {
    answers,
    usage:
      usage === null || usage === undefined
        ? null
        : {
            model: response.model,
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
          },
  };
}

/** Asks OpenAI the observation once, with `client`. */
export function openaiObserve(
  client: HttpClient.HttpClient,
  input: Readonly<{
    apiKey: Redacted.Redacted<string>;
    settings: OpenaiDecisionSettings;
    request: DecisionModelRequest;
  }>,
): Effect.Effect<DecisionModelAnswered, DecisionModelFailed> {
  const format = answerFormatOf(input.request);

  if (format === null) return Effect.fail(failed("decision_model_questions_unsupported"));

  const request = HttpClientRequest.post(openaiResponsesUrl).pipe(
    HttpClientRequest.setHeaders({
      Authorization: `Bearer ${Redacted.value(input.apiKey)}`,
      Accept: "application/json",
    }),
    HttpClientRequest.bodyText(
      JSON.stringify(openaiObservationBody(input.settings, input.request, format)),
      "application/json",
    ),
  );

  return client.execute(request).pipe(
    // A request that never reached OpenAI billed nothing.
    Effect.mapError(
      () => new DecisionModelFailed({ code: "openai_transport_failed", transient: true }),
    ),
    Effect.flatMap((response) => {
      const code = `openai_http_${String(response.status)}`;

      if (response.status < 200 || response.status >= 300)
        return Effect.fail(
          new DecisionModelFailed({ code, transient: transientStatus(response.status) }),
        );

      return response.text.pipe(
        Effect.mapError(() => failed("openai_observation_unreadable")),
        Effect.flatMap((body) => {
          const read = readOpenaiObservation(body, format);

          return read instanceof DecisionModelFailed ? Effect.fail(read) : Effect.succeed(read);
        }),
      );
    }),
  );
}
