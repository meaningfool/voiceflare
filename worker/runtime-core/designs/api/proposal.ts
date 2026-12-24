/**
 * Proposals: what a Design outputs in one pass, either moves or exactly one request.
 * Moves are a closed list; requests are the only way a Design reaches the phase, and there are
 * exactly two: `close`, carrying only the farewell, and `fail`. A closing always lets the output
 * in flight finish before the farewell (#1227), so `close` has no say over it. A Design never
 * names an end reason. A `speak` asks the model for a reply once the output in flight has
 * finished; a timer carries a body of the design's own declared timer type. An `observe` asks the
 * execution's decision model, silently, typed questions about the active step's conversation, from
 * where the view's step last changed, each named, under an id of the design's own that its answers
 * come back with (`observation_result`): only a design that declares `observe` may propose one.
 *
 * The types say what a proposal may be; custom code can still return anything, so every proposal
 * and every set of opening moves is also checked against a strict schema: closed unions, finite
 * non-negative timer lengths, only timer bodies of its timer type, and an `observe` only from a
 * design that declares it, with at least one question, each a known kind with a non-blank
 * description. A proposal that fails the check is a fault in custom code and fails the Run.
 *
 * Piece: designs/api
 * Implements: none
 */
import { Schema } from "effect";
import { strictProblems } from "./strict.ts";

/** The closing's last words: a known sentence, or none (#1025). */
export type Farewell = Readonly<{ kind: "sentence"; text: string }> | Readonly<{ kind: "none" }>;

/** A timer the Design sets: its id and a body of its declared timer type. */
export type DesignTimer<Timer> = Readonly<{ id: string; body: Timer }>;

/**
 * One typed question an observation asks: a boolean, with what it means, from the design's
 * input. The union grows by kind (`choice`, `score`) without changing this one.
 */
export type ObservationQuestion = Readonly<{ kind: "boolean"; description: string }>;

/** The questions an observation asks, by the name its answers come back under. */
export type ObservationQuestions = Readonly<Record<string, ObservationQuestion>>;

/** The closed list of moves, given the design's timer type. */
export type MoveOf<Timer> =
  /** The model replies, once the output in flight has finished. */
  | Readonly<{ kind: "speak" }>
  | Readonly<{ kind: "cut"; outputId: string }>
  /** The decision model answers these questions silently; the answers come back under this id. */
  | Readonly<{ kind: "observe"; observationId: string; questions: ObservationQuestions }>
  | Readonly<{ kind: "set_timer"; timer: DesignTimer<Timer>; afterMs: number }>
  | Readonly<{ kind: "clear_timer"; timerId: string }>;

type Request =
  | Readonly<{ kind: "close"; farewell: Farewell }>
  | Readonly<{ kind: "fail"; cause: string }>;

export type ProposalOf<M> =
  | Readonly<{ kind: "moves"; moves: readonly M[] }>
  | Readonly<{ kind: "request"; request: Request }>;

export function propose<M>(...moves: readonly M[]): ProposalOf<M> {
  return { kind: "moves", moves };
}

export function requestClose(farewell: Farewell): ProposalOf<never> {
  return { kind: "request", request: { kind: "close", farewell } };
}

/**
 * What a design declared that the check of its proposals depends on: its timer type, and whether
 * it observes.
 */
export type ProposalRules = Readonly<{ timers: Schema.Codec<unknown, unknown>; observe: boolean }>;

const identity = Schema.NonEmptyString;

/** Text with something in it: a question's description is never blank. */
const described = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));

/** A question's name, as its answer comes back under it. */
const questionName = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]*$/u));

const observeMove = Schema.Struct({
  kind: Schema.Literal("observe"),
  observationId: identity,
  questions: Schema.Record(
    questionName,
    Schema.Struct({ kind: Schema.Literal("boolean"), description: described }),
  ).check(
    Schema.makeFilter((questions) => Object.keys(questions).length > 0 || "no_question_asked"),
  ),
});

function moveSchema(rules: ProposalRules) {
  return Schema.Union([
    ...(rules.observe ? [observeMove] : []),
    Schema.Struct({ kind: Schema.Literal("speak") }),
    Schema.Struct({ kind: Schema.Literal("cut"), outputId: identity }),
    Schema.Struct({
      kind: Schema.Literal("set_timer"),
      timer: Schema.Struct({
        id: identity,
        body: Schema.toType(rules.timers).annotate({ message: "not_the_declared_timer_type" }),
      }),
      // `Finite` refuses NaN and Infinity.
      afterMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
    Schema.Struct({ kind: Schema.Literal("clear_timer"), timerId: identity }),
  ]);
}

const request = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("close"),
    farewell: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("sentence"), text: Schema.NonEmptyString }),
      Schema.Struct({ kind: Schema.Literal("none") }),
    ]),
  }),
  Schema.Struct({ kind: Schema.Literal("fail"), cause: Schema.String }),
]);

function proposalSchema(rules: ProposalRules) {
  return Schema.Union([
    Schema.Struct({ kind: Schema.Literal("moves"), moves: Schema.Array(moveSchema(rules)) }),
    Schema.Struct({ kind: Schema.Literal("request"), request }),
  ]);
}

/** The schema's problems with what custom code returned as a proposal; empty when it is valid. */
export function proposalProblems<M>(
  proposal: ProposalOf<M>,
  rules: ProposalRules,
): readonly string[] {
  return strictProblems(proposalSchema(rules), proposal, "proposal");
}
