/**
 * Test support: a fake execution for driving the pass end to end without a provider. Its raw
 * messages are a small tagged union a test writes by hand; its commands are recorded, never
 * sent. Translate tags participant words with the step current when the turn was committed and
 * a commit id from a counter, and outputs with the step current when they were created and the
 * tools that view offered. Carry out cuts the output when the participant starts speaking while
 * live, answers every tool call, starts an automatic reply at the end of a turn from the view it
 * already had while live, asks for a reply for each `speak`, gives the provider the whole view,
 * builds the closing from the farewell under the step label `closing` without cutting what is in
 * flight, and forwards Ending's operations with the handle it knows. It supports automatic replies
 * alone and observes nothing, and reports no delivery facts for what it cuts. It is a test double,
 * not a model of Realtime.
 *
 * Piece: executions/contract (test support)
 * Implements: none
 */
import type { EndingOperation } from "./directives.ts";
import type { DriverEvent, EndingOutcome, Settlement } from "./events.ts";
import type { SpeechMove } from "./moves.ts";
import type {
  CarryOutInput,
  CutOutput,
  Execution,
  Performer,
  TranslateInput,
} from "./performer.ts";
import {
  advancedStage,
  type OutputPlayback,
  type OutputStage,
  type PlaybackState,
} from "./playback.ts";
import { PerformerTimer } from "./timers.ts";
import type { OutputUsage, UsageEvidence } from "./usage.ts";
import type { View } from "./view.ts";

export type FakeRaw =
  | Readonly<{ type: "connected"; handle: string }>
  | Readonly<{ type: "speech_started" }>
  | Readonly<{ type: "turn_ended" }>
  | Readonly<{ type: "transcript"; text: string }>
  | Readonly<{ type: "tool_call"; callId: string; name: string; outputId: string }>
  | Readonly<{ type: "output_started"; outputId: string }>
  | Readonly<{ type: "output_ended"; outputId: string; text: string }>
  | Readonly<{ type: "output_played"; outputId: string }>
  | Readonly<{ type: "ack"; procedureId: string }>
  | Readonly<{
      type: "operation_done";
      directiveId: string;
      outcome: EndingOutcome;
      timedOut?: boolean;
      settlement?: Settlement;
      commitId?: string;
      warnings?: readonly string[];
    }>
  | Readonly<{ type: "usage"; usage: readonly UsageEvidence[]; output?: OutputUsage }>
  | Readonly<{ type: "failure"; code: string }>
  | Readonly<{ type: "closed" }>
  | Readonly<{ type: "batch"; messages: readonly FakeRaw[] }>;

export type FakeCommand =
  | Readonly<{ op: "connect"; view: View }>
  | Readonly<{ op: "update_session"; view: View }>
  | Readonly<{ op: "reply"; outputId: string }>
  | Readonly<{ op: "say"; outputId: string; text: string }>
  | Readonly<{ op: "cut"; outputId: string }>
  | Readonly<{ op: "answer_tool"; callId: string }>
  | Readonly<{ op: "close_input" }>
  | Readonly<{
      op: "ending_operation";
      directiveId: string;
      operation: EndingOperation;
      attempt: number;
      handle: string | null;
    }>;

/** What the fake's Performer answers a message with, and a pass's carry-out with. */
type FakeTranslation = ReturnType<Performer<FakeRaw, FakeCommand>["translate"]>;

type FakeCarryOut = ReturnType<Performer<FakeRaw, FakeCommand>["carryOut"]>;

type FakeState = Readonly<{
  handle: string | null;
  /** The view the fake provider was last given. */
  view: View | null;
  outputs: readonly OutputPlayback[];
  outputsCreated: number;
  commits: number;
  committed: Readonly<{ commitId: string; step: string }> | null;
  inputClosed: boolean;
}>;

const initial: FakeState = {
  handle: null,
  view: null,
  outputs: [],
  outputsCreated: 0,
  commits: 0,
  committed: null,
  inputClosed: false,
};

export const fakeExecution: Execution<FakeRaw, FakeCommand> = {
  name: "fake",
  capabilities: { replies: ["automatic"], observe: false },
  interruption: "not_allowed",
  resultWarnings: [],
  create: () => performerOf(initial),
  fresh: (handle) => performerOf({ ...initial, handle }),
};

function performerOf(state: FakeState): Performer<FakeRaw, FakeCommand> {
  return {
    playback: playbackOf(state),
    handle: state.handle,
    translate: (input) => translate(state, input),
    track: (event) => performerOf(track(state, event)),
    carryOut: (input) => carryOut(state, input),
  };
}

function playbackOf(state: FakeState): PlaybackState {
  return {
    outputs: state.outputs,
    audioPlaying: state.outputs.some(
      (output) => output.stage === "started" || output.stage === "ended",
    ),
  };
}

function currentStep(state: FakeState): string {
  return state.view?.stepLabel ?? "none";
}

function stepOf(state: FakeState, outputId: string): string {
  return state.outputs.find((output) => output.outputId === outputId)?.step ?? currentStep(state);
}

// Translate

function translate(state: FakeState, input: TranslateInput<FakeRaw>): FakeTranslation {
  if (input.kind === "timer")
    return {
      performer: performerOf(state),
      events: [
        PerformerTimer.match(input.timer.body, {
          Wait: ({ wait }): DriverEvent => ({
            source: "driver",
            kind: "provider_failure",
            code: `${wait}_timeout`,
          }),
          PlaybackEnd: ({ outputId }): DriverEvent => ({
            source: "driver",
            kind: "output_played",
            outputId,
          }),
          GateOpen: (): DriverEvent => ({ source: "driver", kind: "input_gate_opened" }),
        }),
      ],
    };
  const [next, events] = translateRaw(state, input.raw);

  return { performer: performerOf(next), events };
}

function translateRaw(
  state: FakeState,
  raw: FakeRaw,
): readonly [FakeState, readonly DriverEvent[]] {
  switch (raw.type) {
    case "batch":
      return raw.messages.reduce<readonly [FakeState, readonly DriverEvent[]]>(
        ([current, events], message) => {
          const [next, more] = translateRaw(current, message);

          return [next, [...events, ...more]];
        },
        [state, []],
      );
    case "connected":
      return [
        { ...state, handle: state.handle ?? raw.handle },
        [{ source: "driver", kind: "execution_connected", handle: raw.handle }],
      ];
    case "speech_started":
      return [
        state,
        [{ source: "driver", kind: "participant_started_speaking", warnings: [], ignored: false }],
      ];
    case "turn_ended": {
      const commits = state.commits + 1;
      const committed = { commitId: `commit-${String(commits)}`, step: currentStep(state) };

      return [
        { ...state, commits, committed },
        [{ source: "driver", kind: "participant_turn_ended", ...committed, ignored: false }],
      ];
    }

    case "transcript": {
      const committed = state.committed ?? { commitId: "commit-0", step: currentStep(state) };

      return [
        state,
        [
          {
            source: "driver",
            kind: "participant_text_final",
            ...committed,
            text: raw.text,
            ignored: false,
          },
        ],
      ];
    }

    case "tool_call":
      return [
        state,
        [
          {
            source: "driver",
            kind: "tool_call",
            callId: raw.callId,
            name: raw.name,
            outputId: raw.outputId,
            step: stepOf(state, raw.outputId),
          },
        ],
      ];
    case "output_started":
      return [
        state,
        [
          {
            source: "driver",
            kind: "output_started",
            outputId: raw.outputId,
            step: stepOf(state, raw.outputId),
          },
        ],
      ];
    case "output_ended":
      return [
        state,
        [
          {
            source: "driver",
            kind: "output_ended",
            outputId: raw.outputId,
            step: stepOf(state, raw.outputId),
            text: raw.text,
            audioStarted: raw.text !== "",
          },
        ],
      ];
    case "output_played":
      return [state, [{ source: "driver", kind: "output_played", outputId: raw.outputId }]];
    case "ack":
      return [state, [{ source: "driver", kind: "acknowledgement", procedureId: raw.procedureId }]];
    case "operation_done":
      return [
        state,
        [
          {
            source: "driver",
            kind: "ending_operation_outcome",
            directiveId: raw.directiveId,
            outcome: raw.outcome,
            timedOut: raw.timedOut ?? false,
            settlement: raw.settlement ?? null,
            commitId: raw.commitId ?? null,
            warnings: raw.warnings ?? [],
          },
        ],
      ];
    case "usage":
      return [
        state,
        [
          {
            source: "driver",
            kind: "usage_reported",
            usage: raw.usage,
            output: raw.output ?? null,
          },
        ],
      ];
    case "failure":
      return [state, [{ source: "driver", kind: "provider_failure", code: raw.code }]];
    case "closed":
      return [state, [{ source: "driver", kind: "connection_lost" }]];
  }
}

function track(state: FakeState, event: DriverEvent): FakeState {
  switch (event.kind) {
    case "output_started":
      return state.outputs.some((output) => output.outputId === event.outputId)
        ? advanceOutput(state, event.outputId, "started")
        : {
            ...state,
            outputs: [
              ...state.outputs,
              { outputId: event.outputId, step: event.step, offered: [], stage: "started" },
            ],
          };
    case "output_ended":
      return advanceOutput(state, event.outputId, "ended");
    case "output_played":
      return advanceOutput(state, event.outputId, "played");
    case "output_cut":
      return advanceOutput(state, event.outputId, "cut");
    case "acknowledgement":
    case "input_gate_opened":
    case "output_audio_complete":
    case "connection_lost":
    case "ending_operation_outcome":
    case "execution_connected":
    case "output_text_final":
    case "output_words_produced":
    case "participant_started_speaking":
    case "participant_text_final":
    case "participant_turn_ended":
    case "participant_words_heard":
    case "observation_result":
    case "provider_failure":
    case "tool_call":
    case "usage_reported":
      return state;
  }
}

function advanceOutput(state: FakeState, outputId: string, stage: OutputStage): FakeState {
  return {
    ...state,
    outputs: state.outputs.map((output) =>
      output.outputId === outputId
        ? { ...output, stage: advancedStage(output.stage, stage) }
        : output,
    ),
  };
}

// Carry out

type Work = Readonly<{
  state: FakeState;
  commands: readonly FakeCommand[];
  cut: readonly CutOutput[];
}>;

function carryOut(state: FakeState, input: CarryOutInput): FakeCarryOut {
  // The event's own reaction first: an automatic reply starts from the view the provider already
  // has. Then the Design's new view, so the outputs its moves create belong to the new step.
  const afterEvent = reactToEvent({ state, commands: [], cut: [] }, input);
  const afterView = applyView(afterEvent, input.view);
  const afterMoves = input.moves.reduce(applyMove, afterView);
  let work = afterMoves;

  for (const directive of input.directives) {
    if (directive.kind === "ending_operation") {
      const cancelled =
        directive.operation === "cancel_reply" && directive.outputId !== null
          ? cutOutput(work, directive.outputId, false)
          : work;

      work = command(cancelled, {
        op: "ending_operation",
        directiveId: directive.directiveId,
        operation: directive.operation,
        attempt: directive.attempt,
        handle: cancelled.state.handle,
      });
      continue;
    }

    const closed = command(
      { ...work, state: { ...work.state, inputClosed: true } },
      {
        op: "close_input",
      },
    );

    // No closing cuts the output in flight: the farewell is said after it.
    work =
      directive.farewell.kind === "sentence"
        ? createOutput(
            closed,
            { kind: "say", text: directive.farewell.text },
            directive.closingOutputId,
            "closing",
          )
        : closed;
  }

  return {
    performer: performerOf(work.state),
    commands: work.commands,
    clock: [],
    cut: work.cut,
    delivered: [],
    warnings: [],
  };
}

function reactToEvent(work: Work, input: CarryOutInput): Work {
  const event = input.event;

  if (event === null) return work;

  switch (event.kind) {
    case "participant_started_speaking":
      return input.phase === "live" ? cutInFlight(work) : work;
    case "tool_call":
      return command(work, { op: "answer_tool", callId: event.callId });
    case "participant_turn_ended":
      // An automatic reply starts from the view the provider already has, only while live.
      return input.phase === "live" && work.state.view !== null
        ? createOutput(work, { kind: "reply" }, null)
        : work;
    case "acknowledgement":
    case "input_gate_opened":
    case "output_audio_complete":
    case "connection_lost":
    case "ending_operation_outcome":
    case "execution_connected":
    case "output_cut":
    case "output_ended":
    case "output_played":
    case "output_started":
    case "output_text_final":
    case "output_words_produced":
    case "participant_text_final":
    case "participant_words_heard":
    case "observation_result":
    case "provider_failure":
    case "usage_reported":
      return work;
  }
}

function applyMove(work: Work, move: SpeechMove): Work {
  switch (move.kind) {
    case "cut":
      return cutOutput(work, move.outputId, true);
    case "speak":
      return createOutput(work, { kind: "reply" }, null);
    // The fake observes nothing, so the Run starts no design that does on it.
    case "observe":
      return work;
  }
}

function createOutput(
  work: Work,
  speech: Readonly<{ kind: "reply" }> | Readonly<{ kind: "say"; text: string }>,
  outputId: string | null,
  step: string = currentStep(work.state),
): Work {
  const created = work.state.outputsCreated + 1;
  const id = outputId ?? `out-${String(created)}`;
  const view = work.state.view;
  const offered = speech.kind === "reply" && view !== null ? view.tools : [];

  const state: FakeState = {
    ...work.state,
    outputsCreated: created,
    outputs: [
      ...work.state.outputs,
      { outputId: id, step, offered: offered.map((tool) => tool.name), stage: "requested" },
    ],
  };

  return command(
    { ...work, state },
    speech.kind === "reply"
      ? { op: "reply", outputId: id }
      : { op: "say", outputId: id, text: speech.text },
  );
}

function cutInFlight(work: Work): Work {
  const inFlight = work.state.outputs.findLast(
    (output) => output.stage !== "played" && output.stage !== "cut",
  );

  return inFlight === undefined ? work : cutOutput(work, inFlight.outputId, true);
}

function cutOutput(work: Work, outputId: string, sendCut: boolean): Work {
  const output = work.state.outputs.find((candidate) => candidate.outputId === outputId);

  if (output === undefined || output.stage === "played" || output.stage === "cut") return work;

  const state: FakeState = {
    ...work.state,
    outputs: work.state.outputs.map((candidate) =>
      candidate === output ? { ...candidate, stage: "cut" } : candidate,
    ),
  };

  const marked: Work = {
    ...work,
    state,
    cut: [...work.cut, { outputId: output.outputId, step: output.step, text: "" }],
  };

  return sendCut ? command(marked, { op: "cut", outputId }) : marked;
}

function applyView(work: Work, view: View | null): Work {
  if (view === null || (work.state.view !== null && sameView(work.state.view, view))) return work;

  const next = command(
    work,
    work.state.view === null ? { op: "connect", view } : { op: "update_session", view },
  );

  return { ...next, state: { ...next.state, view } };
}

function command(work: Work, next: FakeCommand): Work {
  return { ...work, commands: [...work.commands, next] };
}

/** Views are plain data built in a stable key order, so their JSON text describes them. */
function sameView(left: View, right: View): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
