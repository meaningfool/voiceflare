/**
 * Cascade's Translate (S1): the driver's messages become typed events, and the playback state
 * follows them.
 *
 * - Participant words: the recognition stream's first word of a turn is speech heard, whose
 *   commit takes its place at once (`participant_words_heard`), so words never committed are
 *   named pending; the turn's end is the commit, tagged with the step current then, with its
 *   words. Once input closed, speech is reported as it is and counts no more.
 * - Speech heard while an output is in flight, in a Run that does not allow interruption, was
 *   spoken over the agent: its commit and its words are reported ignored. Cascade keeps its
 *   recognition stream closed then, so such speech only reaches it through a late stream.
 * - The conversation the model reads takes each counted turn's words as it ends, and each output's
 *   once it played to its end; a cut output's, as Carry out cut it.
 * - Output stages: a reply started with the model's first event, and the farewell with its first
 *   audio; its first text, or the farewell's first audio, is its first words. Its speech complete,
 *   with audio, the execution times its end (`output_audio_complete`); without audio it ended and
 *   played at once. Its `PlaybackEnd` timer is it ended, with its whole text, and played: the
 *   playhead's estimate is the only signal that an output played, and an output's text is filed
 *   only once it played uncut. Nothing from an output already cut reaches the Design or the
 *   Record.
 * - The `GateOpen` timer opens the input gate again (`input_gate_opened`).
 * - The observation awaited is answered once (`observation_result`), with each question it asked
 *   answered by a boolean and a probability, when one is given, finite in [0, 1]; an answer that
 *   leaves one out, or gives another, fails the Run, as its failure and its `Wait`'s expiry do.
 *   What an observation no longer awaited reports, as one cancelled, is read as nothing.
 * - An output's end says whether its audio started, so one that ended with none is never taken as
 *   heard.
 * - A procedure's `Wait` expiry is a provider failure, and so is a provider's operation lost
 *   while the Run is not ending. Once Ending runs, a lost operation settles nothing but what it
 *   took.
 * - Ending's operations are answered by the driver; settling the last answer reports what the
 *   recognition stream's finalization settled: the words of the speech heard, committed then,
 *   nothing to settle when there was no speech, and otherwise the commit whose words never came,
 *   failed. A finalization that does not come within its wait (`last_answer`) fails the settlement,
 *   timed out, and the release Carry out held for it goes.
 * - Usage: each reply will report its usage, which its end settles with the model's account,
 *   naming its output and output tokens; each observation will report its decision model's, once
 *   the decision model was asked it, whether it is still awaited or not, which the driver settles
 *   once, answered or not; the recognition streams and speech report theirs as they settle.
 *
 * Piece: executions/cascade
 * Implements: S1
 */
import type {
  DriverEvent,
  EndingOutcome,
  ObservationAnswer,
  ObservationAnswers,
  ResultWarning,
  Settlement,
} from "../contract/events.ts";
import type { TranslateInput } from "../contract/performer.ts";
import { advancedStage, type OutputStage } from "../contract/playback.ts";
import { PerformerTimer } from "../contract/timers.ts";
import { settledFrom } from "../contract/usage.ts";
import type { CascadeRaw } from "./messages.ts";
import {
  currentStep,
  inFlight,
  lastAnswerWait,
  observationWait,
  outputOf,
  sessionHandle,
  withOutput,
  withTurn,
  type CascadeOutput,
  type CascadeState,
  type PendingOperation,
} from "./state.ts";

export type Translated = readonly [CascadeState, readonly DriverEvent[]];

export function translate(state: CascadeState, input: TranslateInput<CascadeRaw>): Translated {
  if (input.kind === "raw") return translateRaw(state, input.raw);

  return PerformerTimer.match(input.timer.body, {
    Wait: ({ procedureId, wait }): Translated => {
      if (wait === lastAnswerWait) return lastAnswerTimedOut(state, procedureId);

      if (wait === observationWait) return observationTimedOut(state, procedureId);

      return [state, [{ source: "driver", kind: "provider_failure", code: `${wait}_timeout` }]];
    },
    PlaybackEnd: ({ outputId }): Translated => {
      const output = outputOf(state, outputId);

      return output === null || !inFlight(output) ? [state, []] : playedOut(state, output);
    },
    GateOpen: ({ outputId }): Translated =>
      state.gateOutputId === outputId && state.gateTimed
        ? [
            { ...state, gateOpen: true, gateTimed: false },
            [{ source: "driver", kind: "input_gate_opened" }],
          ]
        : [state, []],
  });
}

/** S1's per-event half, in the event's own pass. */
export function track(state: CascadeState, event: DriverEvent): CascadeState {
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

function advance(state: CascadeState, outputId: string, stage: OutputStage): CascadeState {
  return withOutput(state, outputId, (output) => ({
    ...output,
    stage: advancedStage(output.stage, stage),
  }));
}

function translateRaw(state: CascadeState, raw: CascadeRaw): Translated {
  switch (raw.type) {
    case "session.ready": {
      const sessionId = state.sessionId ?? raw.sessionId;
      const ready: CascadeState = { ...state, sessionId };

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

    case "provider.lost":
      return providerLost(state, raw.code);
    case "input.started":
      return speechStarted(state);
    case "input.ended":
      return speechEnded(state, raw.text);
    case "input.finalized":
      return finalized(state, raw.directiveId, raw.text);
    case "reply.started": {
      const output = outputOf(state, raw.outputId);

      if (output === null || output.stage !== "requested") return [state, []];

      return [
        state,
        [
          {
            source: "driver",
            kind: "usage_reported",
            usage: [{ status: "expected", componentRole: "language_model", key: replyKey(output) }],
            output: null,
          },
          {
            source: "driver",
            kind: "output_started",
            outputId: output.outputId,
            step: output.step,
          },
        ],
      ];
    }

    case "reply.text": {
      const output = outputOf(state, raw.outputId);

      return output === null || !inFlight(output)
        ? [state, []]
        : [state, [wordsProduced(output.outputId)]];
    }

    case "reply.tool_call": {
      const output = outputOf(state, raw.outputId);

      return [
        state,
        [
          {
            source: "driver",
            kind: "tool_call",
            callId: raw.callId,
            name: raw.name,
            outputId: raw.outputId,
            step: output?.step ?? currentStep(state),
          },
        ],
      ];
    }

    case "reply.completed": {
      const output = outputOf(state, raw.outputId);

      const usage: DriverEvent = {
        source: "driver",
        kind: "usage_reported",
        usage: [
          settledFrom(
            {
              componentRole: "language_model",
              key: `language_model:${raw.outputId}`,
              pendingKey: null,
            },
            raw.usage,
          ),
        ],
        output: { outputId: raw.outputId, outputTokens: raw.outputTokens },
      };

      if (output === null) return [state, [usage]];

      return [
        withOutput(state, output.outputId, (current) => ({ ...current, text: raw.text })),
        [usage],
      ];
    }

    case "speech.audio": {
      const output = outputOf(state, raw.outputId);

      if (output === null || output.startsAt !== null) return [state, []];
      const started = withOutput(state, output.outputId, (current) => ({
        ...current,
        startsAt: raw.startsAt,
      }));

      // The farewell starts, and says its first words, with its first audio.
      return output.kind === "farewell" && output.stage === "requested"
        ? [
            started,
            [
              {
                source: "driver",
                kind: "output_started",
                outputId: output.outputId,
                step: output.step,
              },
              wordsProduced(output.outputId),
            ],
          ]
        : [started, []];
    }

    case "speech.words": {
      const output = outputOf(state, raw.outputId);

      return output === null || !inFlight(output)
        ? [state, []]
        : [
            withOutput(state, output.outputId, (current) => ({
              ...current,
              words: [...current.words, ...raw.words],
            })),
            [],
          ];
    }

    case "speech.ended":
      return speechComplete(state, raw);
    case "usage":
      return [
        state,
        [
          {
            source: "driver",
            kind: "usage_reported",
            usage: [
              settledFrom(
                { componentRole: raw.componentRole, key: raw.key, pendingKey: null },
                raw.usage,
              ),
            ],
            output: null,
          },
        ],
      ];
    case "observation.started":
      return [
        state,
        [
          {
            source: "driver",
            kind: "usage_reported",
            usage: [
              {
                status: "expected",
                componentRole: "decision_model",
                key: `decision_model:${raw.observationId}`,
              },
            ],
            output: null,
          },
        ],
      ];
    case "observation.completed":
      return observationAnswered(state, raw.observationId, raw.answers);
    case "observation.failed":
      return state.observation?.observationId === raw.observationId
        ? [
            { ...state, observation: null },
            [{ source: "driver", kind: "provider_failure", code: raw.code }],
          ]
        : [state, []];
    case "ending.answered":
      return answered(state, raw.directiveId);
  }
}

/**
 * The decision model answered an observation. Awaited, it is answered: each question it asked,
 * by its name, with a boolean and, when given, a probability of `true` finite in [0, 1]; answers
 * that leave a question out or answer another fail the Run. No longer awaited, it is nothing.
 */
function observationAnswered(
  state: CascadeState,
  observationId: string,
  answers: ObservationAnswers,
): Translated {
  const awaited = state.observation;

  if (awaited?.observationId !== observationId) return [state, []];
  const answered: CascadeState = { ...state, observation: null };
  const names = Object.keys(answers);

  const valid =
    names.length === awaited.questions.length &&
    awaited.questions.every((name) => {
      const answer = answers[name];

      return answer !== undefined && wellFormed(answer);
    });

  return valid
    ? [answered, [{ source: "driver", kind: "observation_result", observationId, answers }]]
    : [answered, [{ source: "driver", kind: "provider_failure", code: "observation_invalid" }]];
}

/** A boolean answer, with no probability or one finite in [0, 1]. */
function wellFormed(answer: ObservationAnswer): boolean {
  const { probability } = answer;

  return (
    answer.kind === "boolean" &&
    typeof answer.value === "boolean" &&
    (probability === undefined ||
      (Number.isFinite(probability) && probability >= 0 && probability <= 1))
  );
}

/**
 * The observation's `Wait` expired: awaited, its answer did not come in time, a provider failure;
 * otherwise it is nothing, the observation answered or cancelled before.
 */
function observationTimedOut(state: CascadeState, observationId: string): Translated {
  const expired: CascadeState =
    state.observationTimed === observationId ? { ...state, observationTimed: null } : state;

  return expired.observation?.observationId === observationId
    ? [
        { ...expired, observation: null },
        [{ source: "driver", kind: "provider_failure", code: "observation_timeout" }],
      ]
    : [expired, []];
}

function replyKey(output: CascadeOutput): string {
  return `language_model:${output.outputId}`;
}

function wordsProduced(outputId: string): DriverEvent {
  return { source: "driver", kind: "output_words_produced", outputId, replyId: null };
}

/**
 * An output's speech completed. With audio the page plays, the execution times its end; with none,
 * it ended and played at once. Its speech's usage settles either way.
 */
function speechComplete(
  state: CascadeState,
  raw: Extract<CascadeRaw, { type: "speech.ended" }>,
): Translated {
  const usage: DriverEvent = {
    source: "driver",
    kind: "usage_reported",
    usage: [
      settledFrom(
        {
          componentRole: "text_to_speech",
          key: `text_to_speech:${raw.outputId}`,
          pendingKey: null,
        },
        raw.usage,
      ),
    ],
    output: null,
  };

  const output = outputOf(state, raw.outputId);

  if (output === null || !inFlight(output) || output.spoken) return [state, [usage]];
  const spoken = withOutput(state, output.outputId, (current) => ({
    ...current,
    spoken: true,
    playbackEndsAt: current.startsAt === null ? null : raw.playbackEndsAt,
  }));

  if (output.startsAt !== null && raw.playbackEndsAt !== null)
    return [
      spoken,
      [usage, { source: "driver", kind: "output_audio_complete", outputId: output.outputId }],
    ];

  const [ended, events] = playedOut(spoken, output);
  const started: readonly DriverEvent[] =
    output.stage === "requested"
      ? [{ source: "driver", kind: "output_started", outputId: output.outputId, step: output.step }]
      : [];

  return [ended, [usage, ...started, ...events]];
}

/**
 * An output played to its end, uncut: it ended, with its whole text, which the model reads from
 * then on, and played.
 */
function playedOut(state: CascadeState, output: CascadeOutput): Translated {
  const text = output.text ?? "";

  return [
    { ...state, history: withTurn(state.history, { role: "agent", text }) },
    [
      {
        source: "driver",
        kind: "output_ended",
        outputId: output.outputId,
        step: output.step,
        text,
        audioStarted: output.startsAt !== null,
      },
      { source: "driver", kind: "output_played", outputId: output.outputId },
    ],
  ];
}

/**
 * Speech heard. While input is open its commit takes its place now, ignored when it was
 * spoken over the agent and the Run does not allow it. After Ending's settlement closed
 * input, it is not the last answer: the final input may be incomplete.
 */
function speechStarted(state: CascadeState): Translated {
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
  const ignored = state.settings.interruption === "not_allowed" && state.outputs.some(inFlight);
  const started: DriverEvent = {
    source: "driver",
    kind: "participant_started_speaking",
    warnings,
    ignored,
  };

  return [
    { ...state, inputs, heard: { commitId, ignored } },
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

/**
 * The recognition stream took the turn as ended: the speech heard is committed with its words,
 * which a counted turn adds to the conversation. Words with no speech heard before them are a
 * commit of their own while input is open.
 */
function speechEnded(state: CascadeState, text: string): Translated {
  if (state.heard === null) {
    if (state.inputClosed || text.trim() === "") return [state, []];
    const [started, startEvents] = speechStarted(state);
    const [ended, endEvents] = speechEnded(started, text);

    return [ended, [...startEvents, ...endEvents]];
  }

  const { commitId, ignored } = state.heard;
  const step = currentStep(state);

  return [
    {
      ...state,
      heard: null,
      commits: [...state.commits, { commitId, step, ignored }],
      history: ignored ? state.history : withTurn(state.history, { role: "participant", text }),
    },
    [
      { source: "driver", kind: "participant_turn_ended", step, commitId, ignored },
      { source: "driver", kind: "participant_text_final", step, commitId, text, ignored },
    ],
  ];
}

/**
 * The finalization that settles the last answer came back. With speech heard, its words commit it,
 * and the last answer settled; with no words to give, it failed, waiting for that commit; with no
 * speech heard, there was nothing to settle.
 */
function finalized(state: CascadeState, directiveId: string, text: string | null): Translated {
  const pending = state.pending.find((candidate) => candidate.directiveId === directiveId);

  if (pending === undefined) return [state, []];
  const heard = state.heard;

  if (heard === null) return [state, [outcome(pending, "done", "nothing_to_settle", null)]];

  if (text === null) return [state, [outcome(pending, "failed", null, heard.commitId)]];
  const [ended, events] = speechEnded(state, text);

  return [ended, [...events, outcome(pending, "done", "settled", heard.commitId)]];
}

/**
 * A provider's operation ended without the Run asking. While the Run is not ending it fails the
 * Run, and usage of what was open may go unreported. In Ending, what was still owed is settled:
 * settling the last answer loses it with the recognition stream.
 */
function providerLost(state: CascadeState, code: string): Translated {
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

/**
 * The finalization that settles the last answer did not come within its wait: with speech heard,
 * the settlement failed, timed out by Cascade's own bound, naming the commit whose words never
 * came; with none, there was nothing to settle. The held release then goes (Carry out).
 */
function lastAnswerTimedOut(state: CascadeState, directiveId: string): Translated {
  const settle = state.pending.find((pending) => pending.directiveId === directiveId);

  if (settle === undefined) return [state, []];
  const commitId = state.heard?.commitId ?? null;

  return [
    state,
    [
      commitId === null
        ? outcome(settle, "done", "nothing_to_settle", null)
        : outcome(settle, "failed", null, commitId, true),
    ],
  ];
}

function answered(state: CascadeState, directiveId: string): Translated {
  const pending = state.pending.find((candidate) => candidate.directiveId === directiveId);

  return pending === undefined ? [state, []] : [state, [outcomeOf(state, pending)]];
}

/**
 * An operation's outcome once the driver answered it. Every operation but settling the last
 * answer is done once the driver carried it out; settling the last answer, answered without its
 * finalization, reports nothing to settle with no speech heard, otherwise the commit whose words
 * never came, failed.
 */
function outcomeOf(state: CascadeState, operation: PendingOperation): DriverEvent {
  if (operation.operation !== "settle_last_answer") return outcome(operation, "done", null, null);
  const commitId = state.heard?.commitId ?? null;

  return commitId === null
    ? outcome(operation, "done", "nothing_to_settle", null)
    : outcome(operation, "failed", null, commitId);
}

function outcome(
  operation: PendingOperation,
  result: EndingOutcome,
  settlement: Settlement | null,
  commitId: string | null,
  timedOut = false,
): DriverEvent {
  return {
    source: "driver",
    kind: "ending_operation_outcome",
    directiveId: operation.directiveId,
    outcome: result,
    timedOut,
    settlement,
    commitId,
    warnings: [],
  };
}
