/**
 * Test support: a fake design for driving the pass: a list of steps with a `next_question` tool
 * that moves to the next step and asks for a reply, plus switches a test sets to make it close,
 * fail, fault or keep timers. Its timer is a `Nudge` of its own type, which asks for a reply. All
 * text comes from its input; it holds no wording of its own.
 *
 * Piece: designs/api (test support)
 * Implements: none
 */
import {
  propose,
  requestClose,
  Schema,
  type Design,
  type DesignEvent,
  type Farewell,
  type Frozen,
  type View,
} from "./design.ts";
import type { MoveOf } from "./proposal.ts";

export type FakeInput = Readonly<{
  steps: readonly string[];
  toolDescription: string;
  /** The farewell sentence, or null for a close with no farewell. */
  farewell: string | null;
  timeLimitMs: number;
  closingAllowanceMs: number;
}>;

export type FakeBehavior = Readonly<{
  /** How the fake answers the time-limit notice. */
  onTimeLimit: "close" | "speak" | "fail";
  /** Arm a timer of this length when a turn ends; clear it when the participant's text is final. */
  nudgeAfterMs: number | null;
  /** Misbehave on this event kind: throw, return an invalid view, or write to the input. */
  fault: Readonly<{
    on: DesignEvent<FakeTimer>["kind"];
    kind: "throw" | "invalid_view" | "write_input";
  }> | null;
}>;

type FakeState = Readonly<{ step: number; turns: number; broken: boolean }>;

/** The fake's timer type: the nudge it gives when a turn's text does not follow in time. */
export const FakeTimer = Schema.TaggedUnion({ Nudge: {} });

type FakeTimer = typeof FakeTimer.Type;

/** What the fake answers an event with: its next state and its proposal. */
type FakeStep = ReturnType<Design<FakeState, FakeInput, FakeTimer>["on"]>;

const fakeInputSchema = Schema.Struct({
  steps: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  toolDescription: Schema.String,
  farewell: Schema.NullOr(Schema.String),
  timeLimitMs: Schema.Finite.check(Schema.isGreaterThan(0)),
  closingAllowanceMs: Schema.Finite.check(Schema.isGreaterThan(0)),
});

const calm: FakeBehavior = {
  onTimeLimit: "close",
  nudgeAfterMs: null,
  fault: null,
};

export function fakeDesign(
  overrides: Partial<FakeBehavior> = {},
): Design<FakeState, FakeInput, FakeTimer> {
  const behavior: FakeBehavior = { ...calm, ...overrides };

  return {
    name: "fake-steps",
    input: { version: "fake-steps-input/v1", schema: fakeInputSchema },
    declarations: {
      timers: FakeTimer,
      timeLimitMs: (input) => input.timeLimitMs,
      closingAllowanceMs: (input) => input.closingAllowanceMs,
      replies: "automatic",
    },
    start: () => ({
      state: { step: 0, turns: 0, broken: false },
      opening: [{ kind: "speak" }],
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
): FakeStep {
  switch (event.kind) {
    case "tool_call": {
      if (event.name !== "next_question") return { state, proposal: propose() };

      if (state.step < input.steps.length - 1)
        return {
          state: { ...state, step: state.step + 1 },
          proposal: propose({ kind: "speak" }),
        };

      // The last `next_question` closes, as provider-led's `finish` does.
      return { state, proposal: requestClose(farewellOf(input)) };
    }

    case "time_limit":
      switch (behavior.onTimeLimit) {
        case "close":
          return { state, proposal: requestClose(farewellOf(input)) };
        case "fail":
          return {
            state,
            proposal: { kind: "request", request: { kind: "fail", cause: "fake_gave_up" } },
          };
        case "speak":
          return { state, proposal: propose({ kind: "speak" }) };
      }

    // The switch above answers every behavior.
    case "participant_turn_ended": {
      const turns = state.turns + 1;
      const moves: MoveOf<FakeTimer>[] = [];

      if (behavior.nudgeAfterMs !== null)
        moves.push({
          kind: "set_timer",
          timer: { id: `nudge-${String(turns)}`, body: FakeTimer.cases.Nudge.make({}) },
          afterMs: behavior.nudgeAfterMs,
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
        Nudge: () => ({ state, proposal: propose<MoveOf<FakeTimer>>({ kind: "speak" }) }),
      });
    case "output_ended":
    case "output_started":
    case "output_delivery_cut":
    case "observation_result":
      return { state, proposal: propose() };
  }
}

function misbehave(
  state: FakeState,
  kind: NonNullable<FakeBehavior["fault"]>["kind"],
  input: Frozen<FakeInput>,
): FakeStep {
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

function viewOf(state: FakeState, input: Frozen<FakeInput>): View {
  const view: View = {
    stepLabel: `step-${state.step + 1}`,
    instructions: input.steps[state.step] ?? "",
    tools: [{ name: "next_question", description: input.toolDescription }],
  };

  if (!state.broken) return view;
  // A view with a voice in it: not part of the minimal view.
  const withVoice = { ...view, voice: "any" };

  return withVoice;
}

function farewellOf(input: Frozen<FakeInput>): Farewell {
  return input.farewell === null ? { kind: "none" } : { kind: "sentence", text: input.farewell };
}
