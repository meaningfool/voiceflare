/**
 * Realtime's Translate (S1): the call driver's messages and the side connection's server events
 * become typed events, and the playback state follows them.
 *
 * - Participant words (X7): OpenAI's committed input item is the commit, its item id the commit
 *   identity, tagged with the step current then; its transcript arrives later as a separate
 *   event under the same id and step. Once input closed, only speech admitted before, or the
 *   item answering a commit the Performer asked for, still counts; the item answering Ending's
 *   commit counts only when participant speech started since the last commit, so audio gathered
 *   with no speech never leaves the transcript waiting for its words (#1244). Text is kept as
 *   OpenAI gave it, outer whitespace included, as the transcript's digest reads it;
 *   a failed transcription is the commit's final text, holding nothing.
 * - Speech started is reported as it is; Carry out decides what it means (X3). Speech that starts
 *   while the agent speaks, in a Run that does not allow interruption, makes its item's
 *   commit ignored: the commit and its words are reported marked ignored (D9).
 * - Output stages, as every execution reports them: a reply the Performer asks for is requested
 *   from then on (Carry out notes it); a reply OpenAI creates has started: one the Performer
 *   asked for carries its procedure's tag and is the output Carry out noted, one OpenAI starts
 *   on its own starts from the view OpenAI has acknowledged (X1) and keeps its tools (X4). A
 *   reply's transcript is its text, and its first text the output's first words; its end is the
 *   output's end; its audio stopping at the browser is the output played, and a reply that ended
 *   with no words and no audio, as one that only calls a tool, has played at its end. Nothing
 *   from an output already cut reaches the Design: its stage stays cut (X2, X3). OpenAI clearing
 *   a reply's audio or truncating its item on its own, other than for Ending's stop, cuts that
 *   output, reported with the text it had then (X3, #10); a truncated item names its output
 *   through the items OpenAI added to the reply's response, or else is the output playing.
 * - A session update's acknowledgement, in the order the updates were sent, gives OpenAI's view;
 *   with a reply's end, it is an acknowledgement for the running procedure.
 * - An error event on the side connection without its close is no event: only its close is the
 *   call lost, and the connection goes on being read.
 * - Answers to Ending's operations become their outcomes; the call's end also settles the cancel
 *   of a reply OpenAI never created, which can no longer play, and so does the side connection
 *   reporting that reply's request unsent (#95). A provider error naming one of the
 *   running procedure's commands is a provider failure, and so is a `Wait` timer's expiry (X8,
 *   D26): a procedure's fails the Run; the one a held release sets for the last answer fails that
 *   settlement, timed out. Realtime sets no `PlaybackEnd` timer: OpenAI reports the output played.
 * - One raw message may hold several events (a transcript that also settles the last answer).
 *   Each event's effects take place in its own pass (R2): an operation's outcome leaves the
 *   operations waiting in that event's pass, through `track`.
 * - Usage (D29), as the provider's events report it (`providerEvents.ts`, `usage.ts`): a
 *   reply OpenAI created will report its usage, which its end settles, naming its output and
 *   OpenAI's output tokens of it (#1273); a reply's first words carry its response's id; a committed input item
 *   will report its transcription's, which the transcription settles, or leaves unknown when it
 *   failed. A session that closes while the Run is not ending may leave usage unreported. Each
 *   message's usage
 *   comes first, so a pass that ends the Run never leaves it out of the Record; a usage event's
 *   pass visits only the Record, so no stage acts on the message's other effects before their
 *   own events' passes (R2).
 * - The handle's facts (R12) and the result's warnings (D22, `warnings.ts`): the side
 *   connection opens with the call and closes when it is lost; speech is buffered until it is
 *   committed, and the answer committed awaits its transcript until it arrives or fails. Speech
 *   that starts after Ending's settlement closed input warns that the final input may be
 *   incomplete, and a start that arrives again under the same event id that it is ambiguous; the
 *   side connection is never reopened, so only that connection can carry a start again. Once
 *   Ending runs, a lost side connection no longer fails the Run: what it still owed is uncertain,
 *   the call is still hung up, and its events may be missing. A command the side driver could not
 *   send is uncertain too, which a fresh Performer meets for every command after a restart. An
 *   uncertain settlement
 *   says whether an answer was left to settle: speech buffered, or an answer committed and not
 *   yet transcribed.
 * - The last answer settles with the transcript of the answer it waits for: the item its commit
 *   produced, or, when no speech was buffered, the answer committed before Ending whose
 *   transcript had not arrived. When the call ends while an answer committed still awaits its
 *   transcript, the release's answer warns that the session closed with input pending; if
 *   settling still waited for it, the
 *   answer is lost with the session: the release's answer is followed by the connection's loss.
 *
 * Piece: executions/realtime
 * Implements: S1, R2, X7, X8, X2, X1, D26, D29, D22, R12, D9
 */
import type { DriverEvent, EndingOutcome, ResultWarning, Settlement } from "../contract/events.ts";
import type { TranslateInput } from "../contract/performer.ts";
import { advancedStage, type OutputStage } from "../contract/playback.ts";
import { PerformerTimer } from "../contract/timers.ts";
import {
  settledFrom,
  type OutputUsage,
  type UsageEvidence,
  type UsageReading,
} from "../contract/usage.ts";
import type { HangupStatus, RealtimeRaw } from "./messages.ts";
import {
  answerAwaited,
  awaitedOutput,
  speaking,
  callHandle,
  currentStep,
  inFlight,
  lastAnswerWait,
  outputOf,
  outputOfItem,
  outputOfRequest,
  outputOfResponse,
  pendingOfEvent,
  withOutput,
  type PendingOperation,
  type RealtimeOutput,
  type RealtimeState,
  type ViewSnapshot,
} from "./state.ts";

export type Translated = readonly [RealtimeState, readonly DriverEvent[]];

export function translate(state: RealtimeState, input: TranslateInput<RealtimeRaw>): Translated {
  const [next, events] = translateInput(state, input);

  return [next, events.map((event) => withLeak(state, event))];
}

/**
 * Ending's cancel of the closing's farewell reply that OpenAI ended on its own after its audio
 * began: that audio ran on past the closing's end, which warns of output leaked after the end
 * (`post_end_output_leaked`), whatever the cancel's outcome (D22, #1154). The warning comes with
 * the cancel's outcome, in a pass after the one whose failure ended the closing, so it follows the
 * closing's own warning.
 */
function withLeak(state: RealtimeState, event: DriverEvent): DriverEvent {
  if (event.kind !== "ending_operation_outcome" || state.leakedOutputId === null) return event;
  const operation = state.pending.find((pending) => pending.directiveId === event.directiveId);

  if (operation?.operation !== "cancel_reply" || operation.outputId !== state.leakedOutputId)
    return event;

  return { ...event, warnings: [...event.warnings, "post_end_output_leaked"] };
}

function translateInput(state: RealtimeState, input: TranslateInput<RealtimeRaw>): Translated {
  if (input.kind === "raw") return translateRaw(state, input.raw);

  return PerformerTimer.match(input.timer.body, {
    Wait: ({ procedureId, wait }): Translated =>
      wait === lastAnswerWait
        ? lastAnswerTimedOut(state, procedureId)
        : [state, [{ source: "driver", kind: "provider_failure", code: `${wait}_timeout` }]],
    PlaybackEnd: ({ outputId }): Translated => [
      state,
      [{ source: "driver", kind: "output_played", outputId }],
    ],
    // Realtime keeps no input gate of its own: it never sets one.
    GateOpen: (): Translated => [state, []],
  });
}

/**
 * The words that settle the last answer did not arrive by the drain checkpoint: the
 * provider failed that settlement, and its outcome says Realtime's own bound ran out (X8) and
 * names the commit it waited for, if any. The answer stays pending; the call is hung up with it
 * (Carry out).
 */
function lastAnswerTimedOut(state: RealtimeState, directiveId: string): Translated {
  const settle = state.pending.find((pending) => pending.directiveId === directiveId);

  return settle === undefined
    ? [state, []]
    : [state, [outcomeOf(settle, "failed", true, null, settle.itemId)]];
}

/**
 * S1's per-event half, run in the event's own pass (R2): the playback stage an event moves its
 * output to, and an Ending operation's outcome, which leaves the operations waiting.
 */
export function track(state: RealtimeState, event: DriverEvent): RealtimeState {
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
    case "provider_failure":
    case "tool_call":
    case "usage_reported":
      return state;
  }
}

function advance(state: RealtimeState, outputId: string, stage: OutputStage): RealtimeState {
  return withOutput(state, outputId, (output) => ({
    ...output,
    stage: advancedStage(output.stage, stage),
  }));
}

function translateRaw(state: RealtimeState, raw: RealtimeRaw): Translated {
  switch (raw.type) {
    case "call.connected": {
      const callId = state.callId ?? raw.callId;
      const connected: RealtimeState = { ...state, callId, sideOpen: true };

      return [
        connected,
        [{ source: "driver", kind: "execution_connected", handle: callHandle(connected, callId) }],
      ];
    }

    case "call.hung_up":
      return hungUp(state, raw.status, raw.timedOut);
    case "call.lost":
      return sideLost(state);
    case "side.error":
      // An error event without its close is not the call lost: the connection still carries
      // OpenAI's events, so the Run goes on. Its close, if one follows, is.
      return [state, []];
    case "session.closed":
      return [
        { ...state, sideOpen: false },
        [...usageUncertainUnlessEnding(state), { source: "driver", kind: "connection_lost" }],
      ];
    case "side.unavailable":
      return sideUnavailable(state, raw.event_id);
    case "session.updated": {
      const [acknowledged, ...waiting] = state.updates;
      const applied = acknowledged?.snapshot ?? state.applied;

      return withProgress({ ...state, updates: waiting, applied }, []);
    }

    case "input_audio_buffer.speech_started":
      return speechStarted(state, raw.item_id, raw.event_id);
    case "input_audio_buffer.speech_stopped":
      return [state, []];
    case "input_audio_buffer.committed":
      return committed(state, raw.item_id);
    case "input_audio_buffer.cleared":
      return answered(state, "discard_later_input", "done", false, null);
    case "conversation.item.input_audio_transcription.completed":
      return withUsage(
        transcribed(state, raw.item_id, raw.transcript),
        transcriptionUsage(raw.item_id, raw.content_index, raw.usage),
      );
    case "conversation.item.input_audio_transcription.failed":
      return withUsage(transcriptionFailed(state, raw.item_id), {
        status: "unavailable",
        componentRole: "speech_to_text",
        key: `${transcriptionKey(raw.item_id)}:failed`,
        pendingKey: transcriptionKey(raw.item_id),
      });
    case "response.created":
      return withUsage(
        created(state, raw.response.id, raw.response.metadata?.runtime_operation_id ?? null),
        {
          status: "expected",
          componentRole: "speech_to_speech",
          key: responseKey(raw.response.id),
        },
      );
    case "response.function_call_arguments.done": {
      const output = outputOfResponse(state, raw.response_id);

      return [
        state,
        [
          {
            source: "driver",
            kind: "tool_call",
            callId: raw.call_id,
            name: raw.name,
            outputId: output?.outputId ?? raw.response_id,
            step: output?.step ?? currentStep(state),
          },
        ],
      ];
    }

    case "response.output_audio_transcript.delta":
      return transcript(state, raw.response_id, (text) => text + raw.delta);
    case "response.output_audio_transcript.done":
      return transcript(state, raw.response_id, () => raw.transcript);
    case "response.done":
      return withUsage(
        responseDone(state, raw.response.id, raw.response.status),
        settledFrom(
          {
            componentRole: "speech_to_speech",
            key: responseKey(raw.response.id),
            pendingKey: null,
          },
          raw.response.usage,
        ),
        replyUsage(state, raw.response.id, raw.response.usage),
      );
    case "output_audio_buffer.started":
      return [audio(state, raw.response_id, "playing"), []];
    case "output_audio_buffer.stopped": {
      const output = outputOfResponse(state, raw.response_id);
      const stopped = audio(state, raw.response_id, "stopped");

      return output === null || output.stage === "cut"
        ? [stopped, []]
        : [stopped, [{ source: "driver", kind: "output_played", outputId: output.outputId }]];
    }

    case "output_audio_buffer.cleared": {
      // OpenAI names the response whose audio it cleared; without a name, it is the one playing.
      const output =
        raw.response_id === null ? playingOutput(state) : outputOfResponse(state, raw.response_id);

      const cleared =
        output === null
          ? state
          : withOutput(state, output.outputId, (current) => ({ ...current, audio: "cleared" }));

      return stopping(state)
        ? answered(cleared, "stop_output", "done", false, null)
        : cutByProvider(cleared, output);
    }

    case "response.output_item.added": {
      const output = outputOfResponse(state, raw.response_id);

      return output === null || output.items.includes(raw.item_id)
        ? [state, []]
        : [
            withOutput(state, output.outputId, (current) => ({
              ...current,
              items: [...current.items, raw.item_id],
            })),
            [],
          ];
    }

    case "conversation.item.truncated":
      // The item OpenAI added to a reply names its output; one it never added is the one playing.
      return stopping(state)
        ? [state, []]
        : cutByProvider(state, outputOfItem(state, raw.item_id) ?? playingOutput(state));
    case "error":
      return providerError(state, raw.error.event_id, raw.error.code);
  }
}

/**
 * Speech started, reported as it is (X3). After Ending's settlement closed input it is not the
 * last answer, which Ending no longer waits for: the final input may be incomplete, or, when the
 * start arrives again under an event id the side connection already carried, ambiguous.
 */
function speechStarted(state: RealtimeState, itemId: string, eventId: string | null): Translated {
  const again = eventId !== null && state.speechStarts.includes(eventId);

  const heard: RealtimeState =
    eventId === null || again
      ? state
      : { ...state, speechStarts: [...state.speechStarts, eventId] };

  const late: readonly ResultWarning[] = again
    ? ["ambiguous_final_activity"]
    : ["final_input_may_be_incomplete"];

  // Speech over the agent, when the Run does not allow interruption, is ignored (D9).
  const over =
    !heard.inputClosed &&
    heard.settings.interruption === "not_allowed" &&
    heard.outputs.some(speaking) &&
    !heard.overAgent.includes(itemId);

  const marked = over ? { ...heard, overAgent: [...heard.overAgent, itemId] } : heard;

  const started: RealtimeState = { ...marked, speechSinceCommit: true };

  return [
    started.inputClosed ? started : { ...started, buffered: itemId },
    [
      {
        source: "driver",
        kind: "participant_started_speaking",
        warnings: state.endingClosedInput ? late : [],
      },
    ],
  ];
}

/**
 * A committed input item is a commit (X7): its id is the commit's, its step the current one. An
 * item that answers Ending's commit when no participant speech started since the last commit
 * holds no answer, only what the buffer gathered without speech: it is no commit, and settling
 * the last answer found nothing to settle, as for an empty commit (#1244).
 */
function committed(state: RealtimeState, itemId: string): Translated {
  // OpenAI transcribes every committed item, whether or not it counts: its usage is expected.
  const expected: UsageEvidence = {
    status: "expected",
    componentRole: "speech_to_text",
    key: transcriptionKey(itemId),
  };

  const consumed: RealtimeState = { ...state, speechSinceCommit: false };
  const admitted = !state.inputClosed || state.committing || state.buffered === itemId;

  if (!admitted) return [consumed, [usageEvent([expected])]];
  const step = currentStep(state);
  const ignored = state.overAgent.includes(itemId);

  const settle = state.pending.find(
    (pending) => pending.operation === "settle_last_answer" && pending.itemId === null,
  );

  if (settle !== undefined && !state.speechSinceCommit)
    return [
      { ...consumed, committing: false },
      [usageEvent([expected]), outcomeOf(settle, "done", false, "nothing_to_settle", null)],
    ];

  const next: RealtimeState = {
    ...consumed,
    commits: [...state.commits, { itemId, step, ignored }],
    overAgent: state.overAgent.filter((candidate) => candidate !== itemId),
    buffered: null,
    awaitingTranscript: itemId,
    committing: false,
    pending: state.pending.map((pending) =>
      pending === settle ? { ...pending, itemId } : pending,
    ),
  };

  return [
    next,
    [
      usageEvent([expected]),
      { source: "driver", kind: "participant_turn_ended", step, commitId: itemId, ignored },
    ],
  ];
}

/** The commit's words arrive later, under its id and its step (X7). */
function transcribed(state: RealtimeState, itemId: string, text: string): Translated {
  const commit = state.commits.find((candidate) => candidate.itemId === itemId);

  if (commit === undefined) return [state, []];
  const heard = withoutAwaiting(state, itemId);

  const words: DriverEvent = {
    source: "driver",
    kind: "participant_text_final",
    step: commit.step,
    commitId: itemId,
    text,
    ignored: commit.ignored,
  };

  const settle = settlingOf(state, itemId);

  if (settle === null) return [heard, [words]];

  return [heard, [words, outcomeOf(settle, "done", false, "settled", itemId)]];
}

/**
 * The item's transcription failed: its text is final and holds nothing, which the Record files
 * as a transcribed commit with no words.
 */
function transcriptionFailed(state: RealtimeState, itemId: string): Translated {
  const commit = state.commits.find((candidate) => candidate.itemId === itemId);
  const failed = withoutAwaiting(state, itemId);

  const words: readonly DriverEvent[] =
    commit === undefined
      ? []
      : [
          {
            source: "driver",
            kind: "participant_text_final",
            step: commit.step,
            commitId: itemId,
            text: "",
            ignored: commit.ignored,
          },
        ];

  const settle = settlingOf(state, itemId);

  if (settle === null) return [failed, words];

  return [failed, [...words, outcomeOf(settle, "done", false, "transcription_failed", itemId)]];
}

/** The item's transcript arrived or failed: it no longer awaits one. */
function withoutAwaiting(state: RealtimeState, itemId: string): RealtimeState {
  return state.awaitingTranscript === itemId ? { ...state, awaitingTranscript: null } : state;
}

function settlingOf(state: RealtimeState, itemId: string): PendingOperation | null {
  return (
    state.pending.find(
      (pending) => pending.operation === "settle_last_answer" && pending.itemId === itemId,
    ) ?? null
  );
}

/**
 * A reply OpenAI created: it started. One the Performer asked for is the output Carry out noted
 * as requested, with the identity, step and tools it was given then; one OpenAI started on its
 * own starts from the view OpenAI has acknowledged (X1).
 */
function created(state: RealtimeState, responseId: string, requestedBy: string | null): Translated {
  if (outputOfResponse(state, responseId) !== null) return [state, []];
  const awaited = requestedBy === null ? null : awaitedOutput(state, requestedBy);

  if (awaited !== null)
    return [
      withOutput(state, awaited.outputId, (current) => ({
        ...current,
        responseId,
        generating: true,
      })),
      [
        {
          source: "driver",
          kind: "output_started",
          outputId: awaited.outputId,
          step: awaited.step,
        },
      ],
    ];
  const unknown: ViewSnapshot = { stepLabel: currentStep(state), offered: [], automatic: false };
  const from: ViewSnapshot = requestedBy === null ? (state.applied ?? unknown) : unknown;

  const output: RealtimeOutput = {
    outputId: responseId,
    responseId,
    step: from.stepLabel,
    offered: from.offered,
    stage: "requested",
    generating: true,
    audio: "none",
    transcript: "",
    requestedBy,
    requestEventId: null,
    items: [],
  };

  return [
    { ...state, outputs: [...state.outputs, output] },
    [{ source: "driver", kind: "output_started", outputId: output.outputId, step: output.step }],
  ];
}

/**
 * A reply's end. A completed one not cut is the output's end, with its transcript. A cancel
 * Ending asked for is answered by it; the end of a reply Carry out cut only lets the running
 * procedure move on.
 *
 * Any other end is OpenAI ending the reply on its own without completing it. Whatever the status,
 * that is a provider failure, which ends the Run while live and fails the closing's reply
 * (#1150). The failure's pass enters Ending, which cuts the
 * unfinished reply, so the Record keeps the words it produced (X3): its final transcript, or else
 * the text it streamed. When the reply is the closing's farewell and its audio had begun, that
 * audio ran on past the closing's end (`withLeak`).
 */
function responseDone(
  state: RealtimeState,
  responseId: string,
  status: "completed" | "cancelled" | "failed" | "incomplete",
): Translated {
  const output = outputOfResponse(state, responseId);

  if (output === null) return withProgress(state, []);

  const ended = withOutput(state, output.outputId, (current) => ({
    ...current,
    generating: false,
  }));

  const cancel = cancelOfReply(ended, output);

  if (cancel !== undefined) return [ended, [outcomeOf(cancel, "done", false, null, null)]];

  if (output.stage === "cut") return withProgress(ended, []);

  if (status !== "completed") {
    const leaked = output.outputId === state.closingOutputId && output.audio !== "none";

    return [
      leaked ? { ...ended, leakedOutputId: output.outputId } : ended,
      [{ source: "driver", kind: "provider_failure", code: `response_${status}` }],
    ];
  }

  const end: DriverEvent = {
    source: "driver",
    kind: "output_ended",
    outputId: output.outputId,
    step: output.step,
    text: output.transcript,
  };

  // A reply that ended with nothing to hear, as one that only calls a tool, has played: OpenAI
  // starts no audio for it, so no audio stopping will report it (D5: a closing waits for it).
  const silent = output.audio === "none" && output.transcript === "";

  return [
    ended,
    silent ? [end, { source: "driver", kind: "output_played", outputId: output.outputId }] : [end],
  ];
}

/**
 * A provider error: an Ending operation's answer, or the running procedure's failure. OpenAI
 * refusing the session update with which settling the last answer stops automatic turns answers
 * the settlement as uncertain, as that update going unsent does: whether the participant's last
 * words settled is unknown.
 */
function providerError(state: RealtimeState, eventId: string | null, code: string): Translated {
  const operation = eventId === null ? undefined : pendingOfEvent(state, eventId);

  if (operation !== undefined && operation.directiveId !== eventId)
    return [state, [uncertainOutcome(state, operation)]];

  if (operation !== undefined) {
    const nothingToDo =
      (operation.operation === "cancel_reply" && code === "response_cancel_not_active") ||
      (operation.operation === "settle_last_answer" && code === "input_audio_buffer_commit_empty");

    const outcome = outcomeOf(
      operation,
      nothingToDo ? "done" : "failed",
      false,
      operation.operation === "settle_last_answer" && nothingToDo ? "nothing_to_settle" : null,
      null,
    );

    return [state, [outcome]];
  }

  if (eventId !== null && state.running?.sent.includes(eventId) === true)
    return [state, [{ source: "driver", kind: "provider_failure", code }]];

  return [state, []];
}

/** Progress a running procedure may be waiting for: an acknowledgement for it, if one runs. */
function withProgress(state: RealtimeState, events: readonly DriverEvent[]): Translated {
  const running = state.running;

  return running === null
    ? [state, events]
    : [
        state,
        [
          ...events,
          { source: "driver", kind: "acknowledgement", procedureId: running.procedureId },
        ],
      ];
}

/**
 * A reply's transcript grows; the first text it holds is the output's first words, from the
 * response OpenAI named.
 */
function transcript(
  state: RealtimeState,
  responseId: string,
  change: (text: string) => string,
): Translated {
  const output = outputOfResponse(state, responseId);

  if (output === null || output.stage === "cut") return [state, []];
  const text = change(output.transcript);

  const changed = withOutput(state, output.outputId, (current) => ({
    ...current,
    transcript: text,
  }));

  const first = output.transcript.trim() === "" && text.trim() !== "";

  return [
    changed,
    first
      ? [
          {
            source: "driver",
            kind: "output_words_produced",
            outputId: output.outputId,
            replyId: responseId,
          },
        ]
      : [],
  ];
}

function audio(
  state: RealtimeState,
  responseId: string,
  progress: RealtimeOutput["audio"],
): RealtimeState {
  const output = outputOfResponse(state, responseId);

  return output === null
    ? state
    : withOutput(state, output.outputId, (current) => ({ ...current, audio: progress }));
}

/** The output whose audio plays at the browser and that is still to be heard, if any. */
function playingOutput(state: RealtimeState): RealtimeOutput | null {
  return state.outputs.find((output) => output.audio === "playing" && inFlight(output)) ?? null;
}

/** Ending's stop is waiting for its answer: the audio OpenAI clears now is the one it stopped. */
function stopping(state: RealtimeState): boolean {
  return state.pending.some((pending) => pending.operation === "stop_output");
}

/**
 * OpenAI cut an output's audio on its own, before it played to its end: on the WebRTC call it
 * clears the audio playing when it hears speech, even with `interrupt_response` off, and
 * truncates the reply's item at what had played. The output is cut from then on, with the text it
 * had then (X3, #10): nothing from it reaches the Design or the Record afterwards, so later
 * transcript text, its transcript's end and its response's end change neither. An output already
 * played or cut, or one OpenAI names that is not the Run's, is left as it is.
 */
function cutByProvider(state: RealtimeState, output: RealtimeOutput | null): Translated {
  if (output === null || !inFlight(output)) return [state, []];

  return [
    withOutput(state, output.outputId, (current) => ({ ...current, audio: "cleared" })),
    [
      {
        source: "driver",
        kind: "output_cut",
        outputId: output.outputId,
        step: output.step,
        text: output.transcript,
      },
    ],
  ];
}

/**
 * The call's end answers the release. A reply only asked for, which OpenAI had not created when
 * the call ended, can no longer be produced or heard: Ending's cancel of it is done too, each
 * outcome in its own pass (R2, X9).
 */
function hungUp(state: RealtimeState, status: HangupStatus, timedOut: boolean): Translated {
  const after: RealtimeState = { ...state, sideOpen: false };
  const release = state.pending.find((candidate) => candidate.operation === "release_session");

  // A session closed while an answer committed still awaited its transcript.
  const closedWithPendingInput: readonly ResultWarning[] =
    status === "ok" && state.awaitingTranscript !== null
      ? ["session_closed_with_pending_input"]
      : [];

  const released =
    release === undefined
      ? []
      : [outcomeOf(release, hangupOutcome(status), timedOut, null, null, closedWithPendingInput)];

  if (status !== "ok") return [after, released];

  // An answer still awaited can no longer arrive: it is lost with the session.
  const lost: readonly DriverEvent[] = answerAwaited(state)
    ? [{ source: "driver", kind: "connection_lost" }]
    : [];

  const neverCreated = state.pending.filter(
    (pending) =>
      pending.operation === "cancel_reply" &&
      pending.outputId !== null &&
      outputOf(state, pending.outputId)?.responseId === null,
  );

  return [
    after,
    [
      ...released,
      ...neverCreated.map((pending) => outcomeOf(pending, "done", false, null, null)),
      ...lost,
    ],
  ];
}

/**
 * The side connection ended for good. While the Run is not ending it fails the Run, and usage it
 * would have carried may go unreported. Once Ending runs it fails nothing: what it still owed
 * Ending is uncertain, the call is still hung up, and the events it would have carried may be
 * missing (a side connection's loss is kept apart from the call's closure).
 */
function sideLost(state: RealtimeState): Translated {
  const lost: RealtimeState = {
    ...state,
    sideOpen: false,
    observationGap: state.observationGap || !state.released,
    lostWhileLive: state.wentLive && !state.ending && !state.inputClosed,
  };

  if (!state.ending)
    return [
      lost,
      [...usageUncertainUnlessEnding(state), { source: "driver", kind: "connection_lost" }],
    ];
  const owed = state.pending.filter((pending) => pending.operation !== "release_session");

  return [lost, owed.map((pending) => uncertainOutcome(lost, pending))];
}

/**
 * A command the side driver could not send: the Ending operation it carried is uncertain, and a
 * running procedure that cannot reach OpenAI has failed. Settling the last answer with no speech
 * buffered sends only its session update, which stops automatic turns: that update going unsent
 * answers the settlement, whose awaited transcript only the side connection could carry. A reply
 * whose request went unsent can never be created or heard: Ending's cancel of it, which waits for
 * its creation, is done (#95).
 */
function sideUnavailable(state: RealtimeState, eventId: string): Translated {
  const operation = pendingOfEvent(state, eventId);

  if (operation !== undefined) return [state, [uncertainOutcome(state, operation)]];
  const neverCreated = cancelOfReply(state, outputOfRequest(state, eventId));

  if (neverCreated !== undefined)
    return [state, [outcomeOf(neverCreated, "done", false, null, null)]];

  if (state.running?.sent.includes(eventId) === true)
    return [state, [{ source: "driver", kind: "provider_failure", code: "side_unavailable" }]];

  return [state, []];
}

/** Ending's cancel of this reply, while it waits for its answer. */
function cancelOfReply(
  state: RealtimeState,
  output: RealtimeOutput | null,
): PendingOperation | undefined {
  return output === null
    ? undefined
    : state.pending.find(
        (pending) => pending.operation === "cancel_reply" && pending.outputId === output.outputId,
      );
}

/**
 * An operation whose effect is unknown; for the last answer, whether an answer was left to
 * settle, and the commit that holds it: the item its commit produced, or the answer committed
 * before Ending. After the side connection was lost while live, the final input may be
 * incomplete: no session settled it (D22).
 */
function uncertainOutcome(state: RealtimeState, operation: PendingOperation): DriverEvent {
  const settle = operation.operation === "settle_last_answer";
  const leftToSettle = state.buffered !== null || operation.itemId !== null;

  return outcomeOf(
    operation,
    "uncertain",
    false,
    settle && !leftToSettle ? "nothing_to_settle" : null,
    settle ? operation.itemId : null,
    settle && state.lostWhileLive ? ["final_input_may_be_incomplete"] : [],
  );
}

function answered(
  state: RealtimeState,
  operation: PendingOperation["operation"],
  outcome: EndingOutcome,
  timedOut: boolean,
  settlement: Settlement | null,
): Translated {
  const pending = state.pending.find((candidate) => candidate.operation === operation);

  if (pending === undefined) return [state, []];

  return [state, [outcomeOf(pending, outcome, timedOut, settlement, null)]];
}

/** An operation's outcome; the operation stops waiting in the outcome's own pass (track). */
function outcomeOf(
  operation: PendingOperation,
  outcome: EndingOutcome,
  timedOut: boolean,
  settlement: Settlement | null,
  commitId: string | null,
  warnings: readonly ResultWarning[] = [],
): DriverEvent {
  return {
    source: "driver",
    kind: "ending_operation_outcome",
    directiveId: operation.directiveId,
    outcome,
    timedOut,
    settlement,
    commitId,
    warnings,
  };
}

// Usage (D29), under the provider's usage keys (`worker/providers/openaiRealtime/usage.ts`).

function responseKey(responseId: string): string {
  return `speech_to_speech:${responseId}`;
}

function transcriptionKey(itemId: string): string {
  return `speech_to_text:${itemId}`;
}

/** A completed transcription settles its item's usage, once per content part. */
function transcriptionUsage(
  itemId: string,
  contentIndex: number | null,
  reading: UsageReading,
): UsageEvidence {
  const pendingKey = transcriptionKey(itemId);

  return settledFrom(
    {
      componentRole: "speech_to_text",
      key: `${pendingKey}:${contentIndex === null ? "unknown" : String(contentIndex)}`,
      pendingKey,
    },
    reading,
  );
}

/**
 * The output a response's end settles, with OpenAI's output tokens of that response, its text
 * and audio together (#1273); unknown when OpenAI's account was not one the decoder accepts.
 */
function replyUsage(
  state: RealtimeState,
  responseId: string,
  reading: UsageReading,
): OutputUsage | null {
  const output = outputOfResponse(state, responseId);

  if (output === null) return null;

  return {
    outputId: output.outputId,
    outputTokens:
      reading.status === "valid"
        ? reading.observations
            .filter(({ measure }) => measure === "output_text" || measure === "output_audio")
            .reduce((sum, { quantity }) => sum + quantity, 0)
        : null,
  };
}

function usageEvent(
  usage: readonly UsageEvidence[],
  output: OutputUsage | null = null,
): DriverEvent {
  return { source: "driver", kind: "usage_reported", usage, output };
}

/** A message's usage goes first, so a pass that ends the Run has already recorded it. */
function withUsage(
  [state, events]: Translated,
  usage: UsageEvidence,
  output: OutputUsage | null = null,
): Translated {
  return [state, [usageEvent([usage], output), ...events]];
}

/** A session that closes while the Run is not ending may leave usage unreported. */
function usageUncertainUnlessEnding(state: RealtimeState): readonly DriverEvent[] {
  return state.ending ? [] : [usageEvent([{ status: "uncertain" }])];
}

function hangupOutcome(status: HangupStatus): EndingOutcome {
  return status === "ok" ? "done" : status;
}
