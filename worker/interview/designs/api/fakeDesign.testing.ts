/**
 * Test support: a fake design for driving the pass: a list of steps with a `next_question` tool, in the manner
 * of Questions, plus switches a test sets to make it close, fail, fault or keep timers. Its timer
 * is a `Nudge` of its own type; it says its nudge as an exact sentence, so it requires
 * `verbatim_sentence` besides automatic replies and tool calls. All text comes from its input; it
 * holds no wording of its own. It is not the Questions design.
 *
 * Piece: designs/api (test support)
 * Implements: none
 * Plan: ../../../../docs/plans/runtime-target-design.md#the-design-api
 */
import { automaticReply } from "../../capabilities/automaticReply.ts";
import { toolCalls } from "../../capabilities/toolCalls.ts";
import { verbatimSentence } from "../../capabilities/verbatimSentence.ts";
import {
  propose,
  requestClose,
  requestFail,
  Schema,
  type Design,
  type DesignEvent,
  type DesignStep,
  type Farewell,
  type Frozen,
  type Move,
  type View,
} from "./design.ts";

export type FakeInput = Readonly<{
  steps: readonly string[];
  toolDescription: string;
  /** The farewell sentence, or null for a close with no farewell. */
  farewell: string | null;
  /** What the fake says when its timer fires. */
  nudge: string;
  timeLimitMs: number;
  closingAllowanceMs: number;
}>;

export type FakeBehavior = Readonly<{
  /** How the fake answers the time-limit notice. */
  onTimeLimit: "close" | "speak" | "fail";
  /** Arm a timer of this length when a turn ends; clear it when the participant's text is final. */
  nudgeAfterMs: number | null;
  /** Start a `check` task when a turn ends. */
  taskOnTurn: boolean;
  /** Misbehave on this event kind: throw, return an invalid view, or write to the input. */
  fault: Readonly<{
    on: DesignEvent<FakeTimer>["kind"];
    kind: "throw" | "invalid_view" | "write_input";
  }> | null;
}>;

type FakeState = Readonly<{ step: number; turns: number; broken: boolean }>;

const requires = [automaticReply, toolCalls, verbatimSentence] as const;

type Requires = typeof requires;

/** The fake's timer type: the nudge it says when a turn's text does not follow in time. */
export const FakeTimer = Schema.TaggedUnion({ Nudge: {} });

type FakeTimer = typeof FakeTimer.Type;

const fakeInputSchema = Schema.Struct({
  steps: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  toolDescription: Schema.String,
  farewell: Schema.NullOr(Schema.String),
  nudge: Schema.String,
  timeLimitMs: Schema.Finite.check(Schema.isGreaterThan(0)),
  closingAllowanceMs: Schema.Finite.check(Schema.isGreaterThan(0)),
});

const calm: FakeBehavior = {
  onTimeLimit: "close",
  nudgeAfterMs: null,
  taskOnTurn: false,
  fault: null,
};

export function fakeDesign(
  overrides: Partial<FakeBehavior> = {},
): Design<FakeState, FakeInput, Requires, FakeTimer> {
  const behavior: FakeBehavior = { ...calm, ...overrides };

  return {
    name: "fake-steps",
    input: { version: "fake-steps-input/v1", schema: fakeInputSchema },
    declarations: {
      requires,
      taskKinds: ["check"],
      timers: FakeTimer,
      timeLimitMs: (input) => input.timeLimitMs,
      closingAllowanceMs: (input) => input.closingAllowanceMs,
    },
    start: () => ({
      state: { step: 0, turns: 0, broken: false },
      opening: [{ kind: "speak", source: { kind: "model" }, inFlight: "finish" }],
    }),
    on: (state, event, input) => {
      if (behavior.fault?.on === event.kind) return misbehave(state, behavior.fault.kind, input);

      return answer(state, event, input, behavior);
    },
    view: (state, input) => viewOf(state, input),
  };
}

function answer(
  state: FakeState,
  event: DesignEvent<FakeTimer>,
  input: Frozen<FakeInput>,
  behavior: FakeBehavior,
): DesignStep<FakeState, Requires, FakeTimer> {
  switch (event.kind) {
    case "tool_call": {
      if (event.name !== "next_question") return { state, proposal: propose() };

      if (state.step < input.steps.length - 1)
        return {
          state: { ...state, step: state.step + 1 },
          proposal: propose({ kind: "speak", source: { kind: "model" }, inFlight: "cut" }),
        };

      // The last `next_question` closes, as `finish_interview` does.
      return { state, proposal: requestClose(farewellOf(input)) };
    }

    case "time_limit":
      switch (behavior.onTimeLimit) {
        case "close":
          return { state, proposal: requestClose(farewellOf(input)) };
        case "fail":
          return { state, proposal: requestFail("fake_gave_up") };
        case "speak":
          return {
            state,
            proposal: propose({
              kind: "speak",
              source: { kind: "sentence", text: input.nudge },
              inFlight: "cut",
            }),
          };
      }

    // The switch above answers every behavior.
    case "participant_turn_ended": {
      const turns = state.turns + 1;
      const moves: Move<Requires, FakeTimer>[] = [];

      if (behavior.nudgeAfterMs !== null)
        moves.push({
          kind: "set_timer",
          timer: { id: `nudge-${String(turns)}`, body: FakeTimer.cases.Nudge.make({}) },
          afterMs: behavior.nudgeAfterMs,
        });

      if (behavior.taskOnTurn)
        moves.push({
          kind: "start_task",
          taskId: `check-${String(turns)}`,
          taskKind: "check",
          input: event.commitId,
        });

      return { state: { ...state, turns }, proposal: propose(...moves) };
    }

    case "participant_text_final":
      return {
        state,
        proposal:
          behavior.nudgeAfterMs === null
            ? propose()
            : propose({ kind: "clear_timer", timerId: `nudge-${String(state.turns)}` }),
      };
    case "timer_fired":
      return FakeTimer.match(event.timer.body, {
        Nudge: () => ({
          state,
          proposal: propose<Move<Requires, FakeTimer>>({
            kind: "speak",
            source: { kind: "sentence", text: input.nudge },
            inFlight: "finish",
          }),
        }),
      });
    case "output_ended":
    case "output_started":
    case "task_result":
      return { state, proposal: propose() };
  }
}

function misbehave(
  state: FakeState,
  kind: NonNullable<FakeBehavior["fault"]>["kind"],
  input: Frozen<FakeInput>,
): DesignStep<FakeState, Requires, FakeTimer> {
  switch (kind) {
    case "throw":
      throw new Error("fake design threw");
    case "invalid_view":
      return { state: { ...state, broken: true }, proposal: propose() };
    case "write_input":
      // Writing to the frozen input throws in strict mode; the harness turns it into a fault.
      Object.assign(input, { farewell: "rewritten" });

      return { state, proposal: propose() };
  }
}

function viewOf(state: FakeState, input: Frozen<FakeInput>): View<Requires> {
  const view: View<Requires> = {
    stepLabel: `step-${state.step + 1}`,
    instructions: input.steps[state.step] ?? "",
    tools: [{ name: "next_question", description: input.toolDescription }],
    replyMode: "automatic",
  };

  if (!state.broken) return view;
  // A view with a voice in it: not part of the minimal view (D7).
  const withVoice = { ...view, voice: "any" };

  return withVoice;
}

function farewellOf(input: Frozen<FakeInput>): Farewell {
  return input.farewell === null ? { kind: "none" } : { kind: "sentence", text: input.farewell };
}
