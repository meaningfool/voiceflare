/**
 * Gemini Live's Translate (S1): the driver's messages become typed events, and the playback state
 * follows them.
 *
 * - Participant words: Gemini's `ACTIVITY_START` is speech heard, whose commit takes its
 *   place at once (`participant_words_heard`), so words never committed are named pending; its
 *   `ACTIVITY_END` is the commit, tagged with the step current then; its transcript fills the
 *   commit, whichever of the two comes first. A transcript with no speech heard is a commit of
 *   its own. Once input closed, speech is reported as it is and counts no more.
 * - Speech Gemini hears while its turn is open, in a Run that does not allow interruption, was
 *   spoken over the agent: its commit and its words are reported ignored (`state.ts`).
 * - Output stages: a reply Carry out asked for is the first model turn Gemini starts after it;
 *   any other turn is a reply Gemini started on its own, from the view it has. A turn's first
 *   transcript delta is its first words; its end is the output's end, with its whole transcript,
 *   and a turn that ended with no audio has played at once. Its audio played once its
 *   `PlaybackEnd` timer fires: the playhead's estimate is the only signal that an output played.
 *   Nothing from an output already cut reaches the Design or the Record.
 * - Gemini cutting a turn on its own (`interrupted`) cuts that output, with the words heard by
 *   then, as the playhead says.
 * - A procedure's `Wait` expiry is a provider failure, and so is Gemini's session lost while
 *   the Run is not ending. Once Ending runs, a lost session settles nothing but what it took.
 * - Ending's operations are answered at once by the driver; settling the last answer reports
 *   what it knows: the words of the last commit if they came, nothing to settle when there is no
 *   speech, and otherwise the commit whose words never came, failed: Stop closes Gemini's session
 *   at once, never waiting for it to finish a turn.
 * - Usage: each model turn will report its usage, which its end settles with Gemini's
 *   account, naming its output and output tokens.
 *
 * Piece: executions/geminiLive
 * Implements: S1
 */
import type { DriverEvent, EndingOutcome, ResultWarning, Settlement } from "../contract/events.ts";
import type { TranslateInput } from "../contract/performer.ts";
import { advancedStage, type OutputStage } from "../contract/playback.ts";
import { PerformerTimer } from "../contract/timers.ts";
import { settledFrom } from "../contract/usage.ts";
import type { GeminiLiveRaw } from "./messages.ts";
import {
  currentStep,
  heardText,
  inFlight,
  outputOf,
  outputOfTurn,
  sessionHandle,
  speaking,
  transcriptOf,
  withOutput,
  type GeminiLiveState,
  type GeminiOutput,
  type PendingOperation,
} from "./state.ts";

export type Translated = readonly [GeminiLiveState, readonly DriverEvent[]];

export function translate(
  state: GeminiLiveState,
  input: TranslateInput<GeminiLiveRaw>,
): Translated {
  if (input.kind === "raw") return translateRaw(state, input.raw);

  return PerformerTimer.match(input.timer.body, {
    Wait: ({ wait }): Translated => [
      state,
      [{ source: "driver", kind: "provider_failure", code: `${wait}_timeout` }],
    ],
    PlaybackEnd: ({ outputId }): Translated => {
      const output = outputOf(state, outputId);

      return output === null || !inFlight(output)
        ? [state, []]
        : [state, [{ source: "driver", kind: "output_played", outputId }]];
    },
    // Gemini Live keeps no input gate of its own: Gemini's `NO_INTERRUPTION` stands in for it.
    GateOpen: (): Translated => [state, []],
  });
}

/** S1's per-event half, in the event's own pass. */
export function track(state: GeminiLiveState, event: DriverEvent): GeminiLiveState {
  switch (event.kind) {
    case "output_started":
      return advance(state, event.outputId, "started");
    case "output_ended":
      return advance(state, event.outputId, "ended");
    case "output_played":
      return advance(state, event.outputId, "played");
    case "output_cut":
      return advance(state, event.outputId, "cut");
    case "ending_operation_outcome":
      return {
        ...state,
        pending: state.pending.filter((pending) => pending.directiveId !== event.directiveId),
      };
    case "acknowledgement":
    case "input_gate_opened":
    case "output_audio_complete":
    case "connection_lost":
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

function advance(state: GeminiLiveState, outputId: string, stage: OutputStage): GeminiLiveState {
  return withOutput(state, outputId, (output) => ({
    ...output,
    stage: advancedStage(output.stage, stage),
  }));
}

function translateRaw(state: GeminiLiveState, raw: GeminiLiveRaw): Translated {
  switch (raw.type) {
    case "session.ready": {
      const sessionId = state.sessionId ?? raw.sessionId;
      const ready: GeminiLiveState = { ...state, sessionId };

      return [
        ready,
        [
          {
            source: "driver",
            kind: "execution_connected",
            handle: sessionHandle(ready, sessionId),
          },
        ],
      ];
    }

    case "session.lost":
      return sessionLost(state, raw.code);
    case "input.started":
      return speechStarted(state);
    case "input.ended":
      return speechEnded(state);
    case "input.transcript":
      return transcribed(state, raw.text);
    case "model.turn":
      return modelTurn(state, raw.turn);
    case "model.audio": {
      const output = outputOfTurn(state, raw.turn);

      return output === null || output.startsAt !== null
        ? [state, []]
        : [
            withOutput(state, output.outputId, (current) => ({
              ...current,
              startsAt: raw.startsAt,
            })),
            [],
          ];
    }

    case "model.transcript":
      return transcriptDelta(state, raw.turn, raw.text, raw.audioMs);
    case "model.tool_call": {
      const output = outputOfTurn(state, raw.turn);

      return [
        state,
        [
          {
            source: "driver",
            kind: "tool_call",
            callId: raw.callId,
            name: raw.name,
            outputId: output?.outputId ?? turnOutputId(raw.turn),
            step: output?.step ?? currentStep(state),
          },
        ],
      ];
    }

    case "model.interrupted": {
      const output = outputOfTurn(state, raw.turn);

      if (output === null || !inFlight(output)) return [state, []];

      return [
        withOutput({ ...state, openingOver: true }, output.outputId, (current) => ({
          ...current,
          generating: false,
        })),
        [
          {
            source: "driver",
            kind: "output_cut",
            outputId: output.outputId,
            step: output.step,
            text: heardText(output, raw.at),
          },
        ],
      ];
    }

    case "model.turn_complete":
      return turnComplete(state, raw);
    case "ending.answered":
      return answered(state, raw.directiveId);
  }
}

/** The output a reply Gemini started on its own is named for its turn. */
function turnOutputId(turn: number): string {
  return `turn-${String(turn)}`;
}

/**
 * Speech heard. While input is open its commit takes its place now, ignored when it was
 * spoken over the agent and the Run does not allow it. After Ending's settlement closed
 * input, it is not the last answer: the final input may be incomplete.
 */
function speechStarted(state: GeminiLiveState): Translated {
  const warnings: readonly ResultWarning[] = state.endingClosedInput
    ? ["final_input_may_be_incomplete"]
    : [];

  // Speech within a commit already heard is that commit's, ignored or not.
  if (state.inputClosed || state.heard !== null) {
    const ignored = !state.inputClosed && state.heard !== null && state.heard.ignored;

    return [state, [{ source: "driver", kind: "participant_started_speaking", warnings, ignored }]];
  }

  const inputs = state.inputs + 1;
  const commitId = `input-${String(inputs)}`;

  const ignored = state.settings.interruption === "not_allowed" && state.outputs.some(speaking);
  const started: DriverEvent = {
    source: "driver",
    kind: "participant_started_speaking",
    warnings,
    ignored,
  };

  return [
    {
      ...state,
      inputs,
      heard: { commitId, ignored, text: null },
      // Gemini may drop an opening spoken over before it starts, and never send its turn (#114).
      openingOver: state.openingOver || !ignored,
    },
    [
      started,
      {
        source: "driver",
        kind: "participant_words_heard",
        step: currentStep(state),
        commitId,
        ignored,
      },
    ],
  ];
}

/** Gemini took the turn as ended: the speech heard is committed, with its words if they came. */
function speechEnded(state: GeminiLiveState): Translated {
  const heard = state.heard;

  if (heard === null) return [state, []];
  const step = currentStep(state);

  const committed: GeminiLiveState = {
    ...state,
    heard: null,
    commits: [...state.commits, { commitId: heard.commitId, step, ignored: heard.ignored }],
    awaitingText: heard.text === null ? heard.commitId : state.awaitingText,
  };

  const ended: DriverEvent = {
    source: "driver",
    kind: "participant_turn_ended",
    step,
    commitId: heard.commitId,
    ignored: heard.ignored,
  };

  return heard.text === null
    ? [committed, [ended]]
    : [committed, [ended, textEvent(heard.commitId, step, heard.text, heard.ignored)]];
}

/**
 * Gemini's transcript of the participant's turn: the words of the commit awaiting them, or of the
 * speech heard and not yet committed; with neither, a commit of its own while input is open.
 */
function transcribed(state: GeminiLiveState, text: string): Translated {
  const awaited = state.commits.find((commit) => commit.commitId === state.awaitingText);

  if (awaited !== undefined)
    return [
      { ...state, awaitingText: null },
      [textEvent(awaited.commitId, awaited.step, text, awaited.ignored)],
    ];

  const heard = state.heard;

  if (heard !== null)
    return [{ ...state, heard: { ...heard, text: `${heard.text ?? ""}${text}` } }, []];

  if (state.inputClosed) return [state, []];
  const [started, startEvents] = speechStarted(state);
  const [ended, endEvents] = speechEnded(started);
  const commitId = started.heard?.commitId;
  const commit = ended.commits.find((candidate) => candidate.commitId === commitId);

  return commit === undefined
    ? [ended, [...startEvents, ...endEvents]]
    : [
        { ...ended, awaitingText: null },
        [
          ...startEvents,
          ...endEvents,
          textEvent(commit.commitId, commit.step, text, commit.ignored),
        ],
      ];
}

function textEvent(commitId: string, step: string, text: string, ignored: boolean): DriverEvent {
  return { source: "driver", kind: "participant_text_final", step, commitId, text, ignored };
}

/**
 * Gemini started a model turn. The reply Carry out asked for, while one awaits its turn, is it;
 * any other is a reply Gemini started on its own, from the view it has. Either way its turn
 * has the tools the session has as it starts, not as it was asked for: when the participant
 * speaks before the opening starts, Gemini may drop it and answer them in its place, by then with
 * its tools (#114). Its usage will be reported with its end.
 */
function modelTurn(state: GeminiLiveState, turn: number): Translated {
  if (outputOfTurn(state, turn) !== null) return [state, []];

  const expected: DriverEvent = {
    source: "driver",
    kind: "usage_reported",
    usage: [{ status: "expected", componentRole: "speech_to_speech", key: usageKey(turn) }],
    output: null,
  };

  const awaited = state.outputs.find(
    (output) => output.turn === null && output.requestedBy !== null && inFlight(output),
  );

  if (awaited !== undefined)
    return [
      withOutput(state, awaited.outputId, (current) => ({
        ...current,
        turn,
        offered: state.offered,
        generating: true,
      })),
      [
        expected,
        {
          source: "driver",
          kind: "output_started",
          outputId: awaited.outputId,
          step: awaited.step,
        },
      ],
    ];

  const output: GeminiOutput = {
    outputId: turnOutputId(turn),
    turn,
    step: currentStep(state),
    offered: state.offered,
    stage: "requested",
    generating: true,
    opened: false,
    startsAt: null,
    audioMs: 0,
    playbackEndsAt: null,
    timed: false,
    deltas: [],
    requestedBy: null,
  };

  return [
    { ...state, outputs: [...state.outputs, output] },
    [
      expected,
      { source: "driver", kind: "output_started", outputId: output.outputId, step: output.step },
    ],
  ];
}

/** A delta of a reply's transcript; its first words are the output's first words. */
function transcriptDelta(
  state: GeminiLiveState,
  turn: number,
  text: string,
  audioMs: number,
): Translated {
  const output = outputOfTurn(state, turn);

  if (output === null || output.stage === "cut") return [state, []];
  const first = transcriptOf(output).trim() === "" && text.trim() !== "";

  const changed = withOutput(state, output.outputId, (current) => ({
    ...current,
    audioMs: Math.max(current.audioMs, audioMs),
    deltas: [...current.deltas, { audioMs, text }],
  }));

  return [
    changed,
    first
      ? [
          {
            source: "driver",
            kind: "output_words_produced",
            outputId: output.outputId,
            replyId: null,
          },
        ]
      : [],
  ];
}

/**
 * A model turn's end settles its usage. An output not cut has ended, with its whole transcript,
 * and one with no audio the page plays has played at once; Carry out times the end of the rest.
 */
function turnComplete(
  state: GeminiLiveState,
  raw: Extract<GeminiLiveRaw, { type: "model.turn_complete" }>,
): Translated {
  const output = outputOfTurn(state, raw.turn);

  const usage: DriverEvent = {
    source: "driver",
    kind: "usage_reported",
    usage: [
      settledFrom(
        { componentRole: "speech_to_speech", key: usageKey(raw.turn), pendingKey: null },
        raw.usage,
      ),
    ],
    output: output === null ? null : { outputId: output.outputId, outputTokens: raw.outputTokens },
  };

  const over: GeminiLiveState = { ...state, openingOver: true };

  if (output === null) return [over, [usage]];

  const ended = withOutput(over, output.outputId, (current) => ({
    ...current,
    generating: false,
    audioMs: Math.max(current.audioMs, raw.audioMs),
    playbackEndsAt: current.opened ? raw.playbackEndsAt : null,
  }));

  if (!inFlight(output)) return [ended, [usage]];

  const end: DriverEvent = {
    source: "driver",
    kind: "output_ended",
    outputId: output.outputId,
    step: output.step,
    text: transcriptOf(output),
    audioStarted: output.opened && output.startsAt !== null,
  };

  const silent = !output.opened || raw.playbackEndsAt === null;

  return [
    ended,
    silent
      ? [usage, end, { source: "driver", kind: "output_played", outputId: output.outputId }]
      : [usage, end],
  ];
}

/**
 * Gemini's session ended without the Run asking. While the Run is not ending it fails the Run,
 * and usage of the turn open may go unreported. In Ending, what was still owed is settled:
 * settling the last answer loses it with the session.
 */
function sessionLost(state: GeminiLiveState, code: string): Translated {
  if (!state.ending)
    return [
      state,
      [
        {
          source: "driver",
          kind: "usage_reported",
          usage: [{ status: "uncertain" }],
          output: null,
        },
        { source: "driver", kind: "provider_failure", code },
      ],
    ];

  return [state, state.pending.map((pending) => outcomeOf(state, pending))];
}

function answered(state: GeminiLiveState, directiveId: string): Translated {
  const pending = state.pending.find((candidate) => candidate.directiveId === directiveId);

  return pending === undefined ? [state, []] : [state, [outcomeOf(state, pending)]];
}

/**
 * An operation's outcome. Every operation but settling the last answer is done once the driver
 * carried it out. Settling the last answer reports what it knows: nothing to settle with no
 * speech heard and every commit's words in, otherwise the commit whose words never came, failed.
 */
function outcomeOf(state: GeminiLiveState, operation: PendingOperation): DriverEvent {
  if (operation.operation !== "settle_last_answer") return outcome(operation, "done", null, null);
  const commitId = state.heard?.commitId ?? state.awaitingText;

  return commitId === null
    ? outcome(operation, "done", "nothing_to_settle", null)
    : outcome(operation, "failed", null, commitId);
}

function outcome(
  operation: PendingOperation,
  result: EndingOutcome,
  settlement: Settlement | null,
  commitId: string | null,
): DriverEvent {
  return {
    source: "driver",
    kind: "ending_operation_outcome",
    directiveId: operation.directiveId,
    outcome: result,
    timedOut: false,
    settlement,
    commitId,
    warnings: [],
  };
}

function usageKey(turn: number): string {
  return `speech_to_speech:turn-${String(turn)}`;
}
