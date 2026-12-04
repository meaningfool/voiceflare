/**
 * Proposals: what a Design outputs in one pass, either moves or exactly one request (D3).
 * Moves are a closed list; requests are the only way a Design reaches the phase, and there are
 * exactly two: `close`, carrying only the farewell, and `fail`. A closing always lets the output
 * in flight finish before the farewell (D5, #1227), so `close` has no say over it. A Design never
 * names an end reason (D12). A `speak` source is the model's reply or a source a capability the
 * design requires adds (D25); a timer carries a body of the design's own declared timer type
 * (D26).
 *
 * The types say what a proposal may be; custom code can still return anything, so every proposal
 * and every set of opening moves is also checked against a strict schema: closed unions, finite
 * non-negative timer lengths, only the task kinds the design declared, only the speech sources
 * its capabilities add, and only timer bodies of its timer type. A proposal that fails the check
 * is a fault in custom code and fails the Run (X10).
 *
 * Piece: designs/api
 * Implements: D3, D5, R4, X10, D26
 * Plan: ../../../../docs/plans/runtime-target-design.md#decisions
 */
import { Schema } from "effect";
import { strictProblems } from "../../capabilities/capability.ts";

/** A value a task receives or returns: plain data, so it can cross to the task runner. */
export type TaskValue =
  | string
  | number
  | boolean
  | null
  | readonly TaskValue[]
  | Readonly<{ [key: string]: TaskValue }>;

/** The model's own reply: the `speak` source every execution has. */
export type ModelSource = Readonly<{ kind: "model" }>;

/** What a `speak` does to the output already playing: cut it, or let it finish first. */
export type InFlight = "cut" | "finish";

/** The closing's last words: a known sentence, or none (#1025). */
export type Farewell = Readonly<{ kind: "sentence"; text: string }> | Readonly<{ kind: "none" }>;

/** A timer the Design sets: its id and a body of its declared timer type (D26). */
export type DesignTimer<Timer> = Readonly<{ id: string; body: Timer }>;

/** The closed list of moves, given the `speak` sources a design may use and its timer type. */
export type MoveOf<Source, Timer> =
  | Readonly<{ kind: "speak"; source: ModelSource | Source; inFlight: InFlight }>
  | Readonly<{ kind: "cut"; outputId: string }>
  | Readonly<{ kind: "start_task"; taskId: string; taskKind: string; input: TaskValue }>
  | Readonly<{ kind: "cancel_task"; taskId: string }>
  | Readonly<{ kind: "set_timer"; timer: DesignTimer<Timer>; afterMs: number }>
  | Readonly<{ kind: "clear_timer"; timerId: string }>;

export type Request =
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

export function requestFail(cause: string): ProposalOf<never> {
  return { kind: "request", request: { kind: "fail", cause } };
}

/** What a design declared that the check of its proposals depends on. */
export type ProposalRules = Readonly<{
  taskKinds: readonly string[];
  /** The `speak` sources its capabilities add; the model's own is always allowed. */
  sources: readonly Schema.Codec<unknown, unknown>[];
  /** Its declared timer type. */
  timers: Schema.Codec<unknown, unknown>;
}>;

// `Finite` refuses NaN and Infinity, which no task value carries.
const taskValue: Schema.Codec<TaskValue> = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
  Schema.Array(Schema.suspend(() => taskValue)),
  Schema.Record(
    Schema.String,
    Schema.suspend(() => taskValue),
  ),
]);

const identity = Schema.NonEmptyString;
const inFlight = Schema.Literals(["cut", "finish"]);

function moveSchema(rules: ProposalRules) {
  return Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("speak"),
      source: Schema.Union([Schema.Struct({ kind: Schema.Literal("model") }), ...rules.sources]),
      inFlight,
    }),
    Schema.Struct({ kind: Schema.Literal("cut"), outputId: identity }),
    Schema.Struct({
      kind: Schema.Literal("start_task"),
      taskId: identity,
      taskKind: Schema.String.check(
        Schema.makeFilter((kind) => rules.taskKinds.includes(kind) || "undeclared_task_kind"),
      ),
      input: taskValue,
    }),
    Schema.Struct({ kind: Schema.Literal("cancel_task"), taskId: identity }),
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
