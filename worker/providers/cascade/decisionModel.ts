/**
 * What Cascade's decision model is asked and answers, whichever provider runs it: one
 * observation's request, the active step's instructions as the caller wrote them, the active
 * step's conversation, from its prompt on, and the typed questions, by name, each with the
 * caller's description; and its answer, a boolean per question, with the probability of true when
 * the provider gives one, and the provider's account of its tokens. It never streams and never
 * calls a tool. Each provider's adapter writes its own request from it and reads its own answer
 * (`cerebrasObservation.ts`, `openaiObservation.ts`, `typesafeObservation.ts`), with what they
 * share here:
 *
 * - Every adapter sends the conversation with each run of the participant's consecutive turns
 *   joined with `\n` into one, as the Run keeps them apart (`joinedTurns`).
 * - Cerebras's and OpenAI's language models answer in strict JSON, one boolean per question,
 *   against one of three static JSON Schemas, for `stepComplete`, `wantsToStop` or both, each with
 *   every key required and no other allowed: the questions' descriptions go in the request's
 *   messages, so a schema never changes with the step and OpenAI compiles each once. Any other set
 *   of questions is refused before any request to them.
 * - Their request's first message frames the evaluation, the one text the Runtime writes itself,
 *   internal and never spoken: the caller's instructions and descriptions follow it as written, in
 *   whatever language they are. The conversation follows as the provider's turns, the agent's as
 *   the assistant's and the participant's as the user's. TypeSafe's Jev, a classifier, takes the
 *   caller's instructions and descriptions with no framing, and answers each question with the
 *   probability that it is true.
 * - One attempt is one HTTP request. A failure says whether the provider billed nothing and may
 *   answer a second time: a `429`, a `5xx` or a connection that failed, which is passing, against
 *   a `400`, a `422`, an answer that does not read, one cut at its token cap, or a refusal, which
 *   is final.
 * - The driver asks through `withObservationRetry`, the one retry policy every decision model
 *   shares, which keeps no clock of its own: an attempt may take as long as it takes, and the one
 *   bound is Cascade's 3,000 ms wait for the observation (`executions/cascade/carryOut.ts`), whose
 *   expiry fails the Run; the Run's release then aborts what is still running. A passing failure
 *   is asked again once, 150 ms later, whenever it comes; if the second attempt cannot finish in
 *   time, the Run's wait cuts it off. Interrupting it aborts the request in flight, or the wait
 *   before the next.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: none; the wait before the retry runs on Effect's Clock.
 */
import { Data, Duration, Effect, Option, Schema } from "effect";

/** One turn of the active step's conversation: the agent's words, or the participant's. */
type ConversationTurn = Readonly<{ role: "agent" | "participant"; text: string }>;

/** One typed question: a boolean, with what it means in the caller's own words. */
type DecisionQuestion = Readonly<{ kind: "boolean"; description: string }>;

/** One observation's request: the step's instructions, the conversation and the questions. */
export type DecisionModelRequest = Readonly<{
  instructions: string;
  history: readonly ConversationTurn[];
  questions: Readonly<Record<string, DecisionQuestion>>;
}>;

/** One question's answer: a boolean, with the probability of `true` when a provider gives one. */
type DecisionAnswer = Readonly<{ kind: "boolean"; value: boolean; probability?: number }>;

/** The decision model's answer: each question's, by its name, and its account of the tokens. */
export type DecisionModelAnswered = Readonly<{
  answers: Readonly<Record<string, DecisionAnswer>>;
  usage: Readonly<{ model: string; inputTokens: number; outputTokens: number }> | null;
}>;

/**
 * The observation could not be answered: its code names why, and `transient` whether the provider
 * billed nothing and may answer if asked again.
 */
export class DecisionModelFailed extends Data.TaggedError("DecisionModelFailed")<{
  code: string;
  transient: boolean;
}> {}

/** The questions the decision models answer, in the order their schemas name them. */
const answerable = ["stepComplete", "wantsToStop"] as const;

type Answerable = (typeof answerable)[number];

/** A strict JSON Schema, as a provider takes it. */
type JsonSchema = Readonly<{
  type: "object";
  properties: Readonly<Record<string, Readonly<{ type: "boolean" }>>>;
  required: readonly string[];
  additionalProperties: false;
}>;

/** The answer's static schema, by the questions it answers, and its name. */
export type AnswerFormat = Readonly<{
  name: string;
  names: readonly Answerable[];
  schema: JsonSchema;
}>;

const formatOf = (names: readonly Answerable[], name: string): AnswerFormat => ({
  name,
  names,
  schema: {
    type: "object",
    properties: Object.fromEntries(names.map((question) => [question, { type: "boolean" }])),
    required: names,
    additionalProperties: false,
  },
});

/** The three static schemas: no other is ever sent. */
const answerFormats: readonly AnswerFormat[] = [
  formatOf(["stepComplete"], "step_complete"),
  formatOf(["wantsToStop"], "wants_to_stop"),
  formatOf(["stepComplete", "wantsToStop"], "step_complete_and_wants_to_stop"),
];

/**
 * The static schema for the request's questions; null for a set of questions none answers, which
 * no request is sent for.
 */
export function answerFormatOf(request: DecisionModelRequest): AnswerFormat | null {
  const asked = Object.keys(request.questions);

  return (
    answerFormats.find(
      ({ names }) =>
        names.length === asked.length &&
        names.every((name) => request.questions[name]?.kind === "boolean"),
    ) ?? null
  );
}

/**
 * The evaluation's framing, the request's first message: the one text the Runtime writes, which
 * no participant hears; the instructions and each question's description follow as the caller
 * wrote them.
 */
export function evaluationFraming(request: DecisionModelRequest, format: AnswerFormat): string {
  return [
    "You evaluate a conversation between an agent and a participant. You never take part in it.",
    "The agent follows these instructions in the current step:",
    request.instructions,
    "After the conversation that follows, answer each question about it with true or false, as JSON with exactly these keys:",
    ...format.names.map((name) => `- ${name}: ${request.questions[name]?.description ?? ""}`),
  ].join("\n\n");
}

/** One turn as a provider's message: the agent's as the assistant's, the participant's as the user's. */
export type DecisionTurn = Readonly<{ role: "assistant" | "user"; content: string }>;

/**
 * The conversation as every decision model is sent it: each run of the participant's consecutive
 * turns joined with `\n` into one; the Run's own conversation stays as it is.
 */
export function joinedTurns(history: readonly ConversationTurn[]): readonly ConversationTurn[] {
  const turns: ConversationTurn[] = [];

  for (const turn of history) {
    const last = turns.at(-1);

    if (turn.role === "participant" && last?.role === "participant")
      turns[turns.length - 1] = { role: "participant", text: `${last.text}\n${turn.text}` };
    else turns.push({ role: turn.role, text: turn.text });
  }

  return turns;
}

/**
 * The conversation as a language model's messages, its participant's turns joined
 * (`joinedTurns`). With no participant turn, an empty one follows, as a request needs one.
 */
export function decisionTurns(history: readonly ConversationTurn[]): readonly DecisionTurn[] {
  const turns = joinedTurns(history).map(({ role, text }): DecisionTurn => ({
    role: role === "agent" ? "assistant" : "user",
    content: text,
  }));

  return turns.some(({ role }) => role === "user")
    ? turns
    : [...turns, { role: "user", content: "" }];
}

/**
 * The answer's JSON text, read against its schema: each question it asked, a boolean, and no
 * other key; null for anything else.
 */
export function readAnswers(
  text: string,
  format: AnswerFormat,
): DecisionModelAnswered["answers"] | null {
  const decoded = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct(Object.fromEntries(format.names.map((name) => [name, Schema.Boolean]))),
    ),
    { onExcessProperty: "error" },
  )(text);

  return Option.getOrNull(
    Option.map(decoded, (values) =>
      Object.fromEntries(
        format.names.map((name) => [
          name,
          { kind: "boolean" as const, value: values[name] === true },
        ]),
      ),
    ),
  );
}

/** Whether a provider's status is a passing refusal it billed nothing for: a `429` or a `5xx`. */
export const transientStatus = (status: number) => status === 429 || status >= 500;

/** The wait before asking again. */
const retryWaitMs = 150;

/**
 * Asks with `attempt`, for as long as it takes: the Run's wait for the observation is the one bound,
 * and interrupting this aborts the request in flight, or the wait before the next. A passing
 * failure is asked once more, 150 ms later, whenever it comes, and `retried` says so first, with
 * the failure and the wait. Any other failure, a second passing one included, fails the
 * observation.
 */
export function withObservationRetry<R>(
  attempt: Effect.Effect<DecisionModelAnswered, DecisionModelFailed, R>,
  retried: (failed: DecisionModelFailed, waitMs: number) => void,
): Effect.Effect<DecisionModelAnswered, DecisionModelFailed, R> {
  return attempt.pipe(
    Effect.catchTag("DecisionModelFailed", (failed) =>
      Effect.gen(function* () {
        if (!failed.transient) return yield* failed;
        retried(failed, retryWaitMs);
        yield* Effect.sleep(Duration.millis(retryWaitMs));

        return yield* attempt;
      }),
    ),
  );
}
