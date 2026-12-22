/**
 * Cerebras Chat Completions (`https://api.cerebras.ai/v1/chat/completions`) as Cascade's decision
 * model: one observation is one request, not streamed, sent with Effect's fetch client
 * (`providerHttpClient.ts`), which aborts it when the observation is interrupted, so a cancelled
 * observation stops at Cerebras too.
 *
 * - The request carries the evaluation's framing, with the step's instructions and the questions'
 *   descriptions, as its one `system` message, then the conversation, each run of the participant's
 *   turns joined into one (`decisionModel.ts`). Its answer is strict JSON against the static
 *   schema of the questions asked (`response_format` of type `json_schema`, `strict`), with no
 *   tool. `reasoning_effort` is always sent, `none` in v1: left out, the model would reason.
 *   `reasoning_format` is never sent, which Cerebras refuses beside a JSON schema as `raw`. The
 *   output is capped at 128 tokens.
 * - The answer reads from its first choice's message: a finish at the cap (`length`) is cut, and
 *   any other finish but `stop`, or a message that does not read against the schema, fails the
 *   observation for good, as does a refused request. A `429`, a `5xx` or a request that never
 *   reached Cerebras fails it as passing, which the driver may ask again
 *   (`withObservationRetry`).
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: Cerebras's Chat Completions API.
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
import type { CerebrasDecisionSettings } from "./settings.ts";

const cerebrasChatCompletionsUrl = "https://api.cerebras.ai/v1/chat/completions";

/** How many tokens an observation's answer may take: its JSON is a few booleans. */
const cerebrasObservationTokenCap = 128;

/** An observation's request body. */
function cerebrasObservationBody(
  settings: CerebrasDecisionSettings,
  request: DecisionModelRequest,
  format: AnswerFormat,
) {
  return {
    model: settings.model,
    stream: false,
    messages: [
      { role: "system", content: evaluationFraming(request, format) },
      ...decisionTurns(request.history),
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: format.name, strict: true, schema: format.schema },
    },
    reasoning_effort: settings.reasoningEffort,
    max_completion_tokens: cerebrasObservationTokenCap,
  };
}

const tokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A `chat.completion`, with the fields the adapter reads. */
const Completion = Schema.Struct({
  model: Schema.NonEmptyString,
  choices: Schema.Array(
    Schema.Struct({
      message: Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  usage: Schema.optional(
    Schema.NullOr(Schema.Struct({ prompt_tokens: tokenCount, completion_tokens: tokenCount })),
  ),
});

const decodeCompletion = Schema.decodeUnknownOption(Schema.fromJsonString(Completion));

const failed = (code: string) => new DecisionModelFailed({ code, transient: false });

/**
 * A completed request's body as the observation's answer, or why it fails for good: a body that
 * does not read, a finish at the cap or any other but `stop`, or a message that does not answer
 * every question asked with a boolean.
 */
function readCerebrasObservation(
  body: string,
  format: AnswerFormat,
): DecisionModelAnswered | DecisionModelFailed {
  const completion = Option.getOrNull(decodeCompletion(body));
  const choice = completion?.choices[0];

  if (completion === null || choice === undefined) return failed("cerebras_observation_unreadable");
  const finish = choice.finish_reason ?? null;

  if (finish === "length") return failed("cerebras_observation_truncated");

  if (finish !== "stop") return failed(`cerebras_observation_incomplete_${finish ?? "unknown"}`);
  const answers = readAnswers(choice.message.content ?? "", format);

  if (answers === null) return failed("cerebras_observation_malformed");
  const { usage } = completion;

  return {
    answers,
    usage:
      usage === null || usage === undefined
        ? null
        : {
            model: completion.model,
            inputTokens: usage.prompt_tokens,
            outputTokens: usage.completion_tokens,
          },
  };
}

/** Asks Cerebras the observation once, with `client`. */
export function cerebrasObserve(
  client: HttpClient.HttpClient,
  input: Readonly<{
    apiKey: Redacted.Redacted<string>;
    settings: CerebrasDecisionSettings;
    request: DecisionModelRequest;
  }>,
): Effect.Effect<DecisionModelAnswered, DecisionModelFailed> {
  const format = answerFormatOf(input.request);

  if (format === null) return Effect.fail(failed("decision_model_questions_unsupported"));

  const request = HttpClientRequest.post(cerebrasChatCompletionsUrl).pipe(
    HttpClientRequest.setHeaders({
      Authorization: `Bearer ${Redacted.value(input.apiKey)}`,
      Accept: "application/json",
    }),
    HttpClientRequest.bodyText(
      JSON.stringify(cerebrasObservationBody(input.settings, input.request, format)),
      "application/json",
    ),
  );

  return client.execute(request).pipe(
    // A request that never reached Cerebras billed nothing.
    Effect.mapError(
      () => new DecisionModelFailed({ code: "cerebras_transport_failed", transient: true }),
    ),
    Effect.flatMap((response) => {
      const code = `cerebras_http_${String(response.status)}`;

      if (response.status < 200 || response.status >= 300)
        return Effect.fail(
          new DecisionModelFailed({ code, transient: transientStatus(response.status) }),
        );

      return response.text.pipe(
        Effect.mapError(() => failed("cerebras_observation_unreadable")),
        Effect.flatMap((body) => {
          const read = readCerebrasObservation(body, format);

          return read instanceof DecisionModelFailed ? Effect.fail(read) : Effect.succeed(read);
        }),
      );
    }),
  );
}
