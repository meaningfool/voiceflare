/**
 * TypeSafe's System One (`https://api.typesafe.ai/v1/systemone`, OpenAPI `0.2.0`) as Cascade's
 * decision model: Jev, a classifier rather than a language model, answers each yes-or-no question
 * with the probability that it is true. One observation is one request, sent with Effect's fetch
 * client (`providerHttpClient.ts`), which aborts it when the observation is interrupted, so a
 * cancelled observation stops at TypeSafe too.
 *
 * - The request names the settings' model, `jev-latest`, and the state its questions are about as
 *   structured JSON: the step's instructions as the caller wrote them (`stepInstructions`) and the
 *   step's conversation (`conversation`), each turn the agent's or the participant's, each run of
 *   the participant's consecutive turns joined with `\n` into one (`decisionModel.ts`). Each
 *   question goes by its name as a `noul` question whose instructions are the caller's
 *   description, as written: the Runtime adds no framing of its own, in any language.
 * - The answer reads each question asked as a `noul` answer, the probability of true, finite from
 *   0 to 1: the question's value is true when that probability reaches the settings' `threshold`,
 *   and the probability is kept beside it, whether the value is true or false. The model is the one
 *   TypeSafe names in its answer, which may differ from the alias asked, and the tokens are its
 *   usage's, both required.
 * - A request TypeSafe refuses, such as a `400` or a `422`, or an answer that does not read, leaves
 *   a question out or gives a probability outside 0 to 1, fails the observation for good. A `429`,
 *   a `5xx` or a request that never reached TypeSafe fails it as passing, which the driver may ask
 *   again (`withObservationRetry`).
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: TypeSafe's System One API.
 */
import { Effect, Option, Redacted, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import {
  DecisionModelFailed,
  joinedTurns,
  transientStatus,
  type DecisionModelAnswered,
  type DecisionModelRequest,
} from "./decisionModel.ts";
import type { TypesafeDecisionSettings } from "./settings.ts";

const typesafeSystemOneUrl = "https://api.typesafe.ai/v1/systemone";

/** An observation's request body: the model, the state and each question as a `noul` one. */
function typesafeObservationBody(
  settings: TypesafeDecisionSettings,
  request: DecisionModelRequest,
) {
  return {
    model: settings.model,
    state: {
      stepInstructions: request.instructions,
      conversation: joinedTurns(request.history),
    },
    questions: Object.fromEntries(
      Object.entries(request.questions).map(([name, question]) => [
        name,
        { type: "noul", instructions: question.description },
      ]),
    ),
  };
}

const tokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A `noul` answer: the probability that the question is true, finite from 0 to 1. */
const NoulAnswer = Schema.Struct({
  type: Schema.Literal("noul"),
  noul: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});

const failed = (code: string) => new DecisionModelFailed({ code, transient: false });

/**
 * A completed request's body as the observation's answer, or why it fails for good: a body that
 * does not read as a System One response answering every question asked with a `noul`, the model
 * that answered and its tokens.
 */
function readTypesafeObservation(
  body: string,
  settings: TypesafeDecisionSettings,
  names: readonly string[],
): DecisionModelAnswered | DecisionModelFailed {
  const response = Option.getOrNull(
    Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Struct({
          model: Schema.NonEmptyString,
          answers: Schema.Struct(Object.fromEntries(names.map((name) => [name, NoulAnswer]))),
          usage: Schema.Struct({ input_tokens: tokenCount, output_tokens: tokenCount }),
        }),
      ),
    )(body),
  );

  if (response === null) return failed("typesafe_observation_malformed");
  const noul: Readonly<Record<string, typeof NoulAnswer.Type>> = response.answers;
  const answers: Record<string, DecisionModelAnswered["answers"][string]> = {};

  for (const name of names) {
    const probability = noul[name]?.noul;

    if (probability === undefined) return failed("typesafe_observation_malformed");
    answers[name] = { kind: "boolean", value: probability >= settings.threshold, probability };
  }

  return {
    answers,
    usage: {
      model: response.model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    },
  };
}

/** Asks TypeSafe the observation once, with `client`. */
export function typesafeObserve(
  client: HttpClient.HttpClient,
  input: Readonly<{
    apiKey: Redacted.Redacted<string>;
    settings: TypesafeDecisionSettings;
    request: DecisionModelRequest;
  }>,
): Effect.Effect<DecisionModelAnswered, DecisionModelFailed> {
  const names = Object.keys(input.request.questions);

  // System One needs at least one question.
  if (names.length === 0) return Effect.fail(failed("decision_model_questions_unsupported"));

  const request = HttpClientRequest.post(typesafeSystemOneUrl).pipe(
    HttpClientRequest.setHeaders({
      Authorization: `Bearer ${Redacted.value(input.apiKey)}`,
      Accept: "application/json",
    }),
    HttpClientRequest.bodyText(
      JSON.stringify(typesafeObservationBody(input.settings, input.request)),
      "application/json",
    ),
  );

  return client.execute(request).pipe(
    // A request that never reached TypeSafe billed nothing.
    Effect.mapError(
      () => new DecisionModelFailed({ code: "typesafe_transport_failed", transient: true }),
    ),
    Effect.flatMap((response) => {
      const code = `typesafe_http_${String(response.status)}`;

      if (response.status < 200 || response.status >= 300)
        return Effect.fail(
          new DecisionModelFailed({ code, transient: transientStatus(response.status) }),
        );

      return response.text.pipe(
        Effect.mapError(() => failed("typesafe_observation_unreadable")),
        Effect.flatMap((body) => {
          const read = readTypesafeObservation(body, input.settings, names);

          return read instanceof DecisionModelFailed ? Effect.fail(read) : Effect.succeed(read);
        }),
      );
    }),
  );
}
