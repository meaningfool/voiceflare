/**
 * Cascade's Translate (S1): raw messages from the session, speech-input, model and output
 * drivers become typed events, and the playback state follows them.
 *
 * - Participant words (X7): final text accumulates as the provider gave it until the
 *   speech-input driver's end of turn, or until a finalization settles it; that is the commit.
 *   Its text is the pieces joined as given, with its outer whitespace trimmed once, as package
 *   7's turn taking keeps a participant's text (`worker/providers/cascade/turnTaking.ts`), so the
 *   transcript snapshot's digest is package 7's for the same provider messages. It carries the
 *   step current then and a commit id from a counter, and becomes two events: the turn ended,
 *   then its text. The first words heard take the commit's place before it, as package 7 starts
 *   its participant item then, so words never committed stay pending in the result; settling
 *   the last answer that does not come out names that commit. An end of turn with no text
 *   admits no turn, as in package 7; after input closed, none either.
 * - Speech started is reported as it is; Carry out decides whether it cuts (X3). Speech that
 *   starts, or words first heard, while the interviewer speaks, in a Run that does not allow
 *   interruption, make their commit ignored: its events are marked ignored and its text never
 *   enters the model's history (D9). A turn's end closes the listening opportunity.
 * - A model response's text and end are acknowledgements of the running procedure; its tool
 *   calls are tool calls of the output it belongs to. Its text items are joined in order with a
 *   single space, and an item without text adds nothing, as package 7 joins them; synthesis
 *   receives the same separator. At its end, the reply's whole text is reported, since synthesis
 *   may still stream it: a restart before the output ends keeps it, as package 7 keeps it. Nothing from an output already cut
 *   reaches the Design as speech: its text is dropped and its stage stays cut (X2, X3).
 * - Output stages, as every execution reports them: an output is requested when Carry out asks
 *   for it; started when the provider begins producing it, at the model's first answer (text or
 *   a call), or for a sentence at its first audio; ended when its end was delivered to the
 *   browser, with the text submitted for synthesis; played when the browser finished it, at
 *   `playbackEndsAt`, for which Carry out sets a `PlaybackEnd` timer (D26); cut when it stopped
 *   before.
 * - Answers to Ending's operations become their outcomes; a `Wait` timer's expiry is a provider
 *   failure (X8). Each timer is matched by its type, never by its id. The waits on Ending's
 *   settlement of the last answer end in that settlement's outcome, as package 7's Runtime
 *   settles its final input (`worker/runtime/conversationObserve.ts`): at the quiet second, with
 *   still no words heard, nothing was left to settle; at the drain checkpoint, with words heard
 *   and not settled, it failed, timed out. A session then released with those words unsettled
 *   closed with input pending, as package 7's Runtime warns when the session closes with its
 *   active input item set (D22).
 * - One raw message may hold several events (a finalization: the turn ended, its text, then the
 *   answer to whoever asked for it). Each event's effects take place in its own pass (R2):
 *   Translate keeps what the message says, and `track` applies an answer to a finalization and
 *   an operation's outcome in that event's pass, so Carry out acts on them only then.
 * - Usage (D29, `usage.ts`): an output that started expects its model response, if it asks the
 *   model, and its synthesis; the output driver's account settles both, with the model's account
 *   the model driver gave, or unknown usage. A response a move cut runs on to its end (D17): when
 *   synthesis settles before it ends, the model's usage settles at its end. The usage that
 *   settles a model response names its output and the model's output tokens (#1273). A listening
 *   opportunity expects its speech input when it opens and settles it when it closes. A session that closes while the Run is not
 *   ending may leave usage unreported (`observeConversationUsage` in
 *   `worker/runtime/conversationUsage.ts`). Each message's usage comes first, so a pass that
 *   ends the Run never leaves it out of the Record; a usage event's pass visits only the Record,
 *   so no stage acts on the message's other effects before their own events' passes (R2).
 * - A command no session could carry, as after a restart, leaves the Ending operation it served
 *   uncertain, as package 7's kit answers `cascade_session_unavailable` (D22); settling the last
 *   answer says whether text was left to settle.
 * - The browser closing its media attachment is the session's loss while the Run has not begun
 *   Ending, as package 7 ends a Live Run whose media detached; once Ending sent its operations it
 *   changes nothing, since the page closes its attachment once the end was announced and the
 *   providers still serve Ending (`worker/providers/cascade/runtimeSession.ts`).
 *
 * Piece: executions/cascade
 * Implements: S1, R2, X7, X8, X2, D17, D26, D29, D22, D9
 * Plan: ../../../../docs/plans/runtime-target-design.md#stages
 */
import type { DriverEvent, EndingOutcome, ResultWarning, Settlement } from "../contract/events.ts";
import type { TranslateInput } from "../contract/performer.ts";
import { advancedStage, type OutputStage } from "../contract/playback.ts";
import { PerformerTimer } from "../contract/timers.ts";
import type { OutputUsage, UsageEvidence } from "../contract/usage.ts";
import type { CascadeCommand, CascadeRaw, ReleaseStatus } from "./messages.ts";
import {
  currentStep,
  heardCommit,
  nextCommitId,
  outputOf,
  sessionHandle,
  speaking,
  type LastAnswerWait,
  unheard,
  withOutput,
  type CascadeOutput,
  type CascadeState,
  type ModelProgress,
  type PendingOperation,
} from "./state.ts";
import { expectedUsage, settledUsage } from "./usage.ts";

export type Translated = readonly [CascadeState, readonly DriverEvent[]];

export function translate(state: CascadeState, input: TranslateInput<CascadeRaw>): Translated {
  if (input.kind === "raw") return translateRaw(state, input.raw);

  return [
    state,
    [
      PerformerTimer.match(input.timer.body, {
        Wait: ({ procedureId, wait }): DriverEvent | null =>
          isLastAnswerWait(wait)
            ? lastAnswerWaitEnded(state, procedureId, wait)
            : { source: "driver", kind: "provider_failure", code: `${wait}_timeout` },
        PlaybackEnd: ({ outputId }): DriverEvent => ({
          source: "driver",
          kind: "output_played",
          outputId,
        }),
      }),
    ].filter((event) => event !== null),
  ];
}

function isLastAnswerWait(wait: string): wait is LastAnswerWait {
  return wait === "last_answer_quiet" || wait === "last_answer";
}

/**
 * A wait on Ending's settlement of the last answer ended while it had no outcome. At the quiet
 * second, with still no words heard, there was nothing to settle; words heard meanwhile are
 * waited for until the drain checkpoint, where the settlement fails, timed out, with them still
 * pending under the commit they took.
 */
function lastAnswerWaitEnded(
  state: CascadeState,
  directiveId: string,
  wait: LastAnswerWait,
): DriverEvent | null {
  const settle = state.pending.find((pending) => pending.directiveId === directiveId);

  if (settle === undefined) return null;

  if (wait === "last_answer") return outcomeOf(settle, "failed", true, null, heardCommit(state));

  return unheard(state) ? outcomeOf(settle, "done", true, "nothing_to_settle") : null;
}

/**
 * S1's per-event half, run in the event's own pass (R2): the playback stage an event moves its
 * output to; a finalization's answer, which lets the procedure that asked for it move on; an
 * Ending operation's outcome, which leaves the operations waiting; a commit's text, which the
 * handle no longer needs to keep (R12).
 */
export function track(state: CascadeState, event: DriverEvent): CascadeState {
  switch (event.kind) {
    case "output_started":
      return advance(state, event.outputId, "started");
    case "output_ended":
      return advance(state, event.outputId, "ended");
    case "output_played":
      return advance(state, event.outputId, "played");
    case "acknowledgement":
      return state.settles[0] === event.procedureId
        ? {
            ...state,
            settles: state.settles.slice(1),
            settled: [...state.settled, event.procedureId],
          }
        : state;
    case "ending_operation_outcome":
      // An operation with an outcome, a settlement whose wait ended included, no longer waits
      // for a finalization's answer.
      return {
        ...state,
        settles: state.settles.filter((owner) => owner !== event.directiveId),
        pending: state.pending.filter((pending) => pending.directiveId !== event.directiveId),
      };
    case "participant_text_final":
      return state.unfiled === event.commitId ? { ...state, unfiled: null } : state;
    case "connection_lost":
    case "execution_connected":
    case "output_text_final":
    case "output_words_produced":
    case "participant_started_speaking":
    case "participant_turn_ended":
    case "participant_words_heard":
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
  switch (raw.driver) {
    case "session":
      return fromSession(state, raw);
    case "speech_input":
      return fromSpeechInput(state, raw);
    case "model":
      return fromModel(state, raw);
    case "output":
      return fromOutput(state, raw);
  }
}

function fromSession(
  state: CascadeState,
  raw: Extract<CascadeRaw, { driver: "session" }>,
): Translated {
  switch (raw.type) {
    case "connected": {
      const sessionId = state.sessionId ?? raw.sessionId;

      return [
        { ...state, sessionId },
        [
          {
            source: "driver",
            kind: "execution_connected",
            handle: sessionHandle(state, sessionId),
          },
        ],
      ];
    }

    case "released":
      return answered(
        state,
        "release_session",
        null,
        releaseOutcome(raw.status),
        raw.timedOut,
        // Words heard and never settled are lost with the session (D22).
        raw.status === "ok" && !unheard(state) ? ["session_closed_with_pending_input"] : [],
      );
    case "closed":
      return [
        state,
        [
          ...(state.ending ? [] : [usageEvent([{ status: "uncertain" }])]),
          { source: "driver", kind: "connection_lost" },
        ],
      ];
    case "detached":
      return state.ending
        ? [state, []]
        : [
            state,
            [usageEvent([{ status: "uncertain" }]), { source: "driver", kind: "connection_lost" }],
          ];
    case "unavailable":
      return unavailable(state, raw.command);
  }
}

/**
 * A command no session carried: the Ending operation it served is uncertain. Settling the last
 * answer says whether any text was left to settle.
 */
function unavailable(state: CascadeState, command: CascadeCommand): Translated {
  const served = (operation: PendingOperation["operation"], outputId: string | null = null) =>
    state.pending.find(
      (pending) => pending.operation === operation && pending.outputId === outputId,
    );

  const operation =
    command.driver === "speech_input" && command.op === "finalize"
      ? state.pending.find((pending) => pending.directiveId === state.settles[0])
      : command.driver === "speech_input" && command.op === "discard"
        ? served("discard_later_input")
        : command.driver === "output" && command.op === "cancel"
          ? served("cancel_reply", command.outputId)
          : command.driver === "output" && command.op === "stop" && command.outputId === null
            ? served("stop_output")
            : undefined;

  if (operation === undefined) return [state, []];
  const settle = operation.operation === "settle_last_answer";
  const settlement = settle && unheard(state) ? "nothing_to_settle" : null;

  return [
    state,
    [outcomeOf(operation, "uncertain", false, settlement, settle ? heardCommit(state) : null)],
  ];
}

function fromSpeechInput(
  state: CascadeState,
  raw: Extract<CascadeRaw, { driver: "speech_input" }>,
): Translated {
  switch (raw.type) {
    case "speech_started":
      return [
        overInterviewer(state),
        [{ source: "driver", kind: "participant_started_speaking", warnings: [] }],
      ];
    case "transcript": {
      // After input closed, only text a finalization is settling still counts.
      if (!raw.final || (state.inputClosed && state.settles.length === 0)) return [state, []];
      const heard = { ...state, heard: state.heard + raw.text };

      // The first words heard take their commit's place, as package 7 starts its participant
      // item then (`worker/providers/cascade/turnTaking.ts`); the commit fills it.
      if (!unheard(state) || unheard(heard)) return [heard, []];
      const first = overInterviewer(heard);

      return [
        first,
        [
          {
            source: "driver",
            kind: "participant_words_heard",
            ...nextCommit(state),
            ignored: first.overInterviewer,
          },
        ],
      ];
    }

    case "turn_ended": {
      if (state.inputClosed) return [state, []];
      // The turn's end closed the opportunity (D9).
      const closed = { ...state, listening: false };

      // An end of turn without recognized text admits nothing, and listening goes on afresh.
      return unheard(state)
        ? [{ ...closed, heard: "", overInterviewer: false }, []]
        : commit(closed);
    }

    case "finalized": {
      // The words are committed in the first event's pass; the answer to whoever asked for the
      // finalization takes effect in its own pass, after them (R2).
      const owner = state.settles[0];
      const nothing = unheard(state);

      const [committed, words] = nothing
        ? [{ ...state, heard: "", overInterviewer: false }, []]
        : commit(state);

      if (owner === undefined) return [committed, words];
      const operation = state.pending.find((pending) => pending.directiveId === owner);

      if (operation !== undefined) {
        const settlement = nothing ? "nothing_to_settle" : "settled";
        const commitId = nothing ? null : `commit-${String(committed.commits)}`;

        return [committed, [...words, outcomeOf(operation, "done", false, settlement, commitId)]];
      }

      return [
        committed,
        [...words, { source: "driver", kind: "acknowledgement", procedureId: owner }],
      ];
    }

    case "discarded":
      return answered(state, "discard_later_input", null, "done", false);
    case "failed":
      return [state, [{ source: "driver", kind: "provider_failure", code: raw.code }]];
    case "listening":
      return [state, [usageEvent([expectedUsage("speech_to_text", raw.opportunityId)])]];
    case "usage":
      return [
        state,
        [
          usageEvent([
            settledUsage("speech_to_text", raw.opportunityId, {
              provider: raw.provider,
              model: raw.model,
              quantities: { input_audio: raw.audioMs },
            }),
          ]),
        ],
      ];
  }
}

/** The commit the words heard since the last one take: its id from the counter, the step now. */
function nextCommit(state: CascadeState) {
  return { commitId: nextCommitId(state), step: currentStep(state) };
}

/**
 * Speech heard while the interviewer speaks, in a Run that does not allow interruption: the
 * words since the last commit are spoken over the interviewer (D9).
 */
function overInterviewer(state: CascadeState): CascadeState {
  const over =
    !state.inputClosed && state.interruption === "not_allowed" && state.outputs.some(speaking);

  return over && !state.overInterviewer ? { ...state, overInterviewer: true } : state;
}

/**
 * A commit: the text heard so far becomes a participant turn, in the history and as events. One
 * spoken over the interviewer is ignored: its events say so, and the history leaves it out (D9).
 */
function commit(state: CascadeState): Translated {
  const commits = state.commits + 1;
  const tagged = { ...nextCommit(state), ignored: state.overInterviewer };
  const text = state.heard.trim();

  return [
    {
      ...state,
      commits,
      heard: "",
      heardBefore: null,
      unfiled: tagged.commitId,
      overInterviewer: false,
      history: tagged.ignored
        ? state.history
        : [...state.history, { role: "participant", text, outputId: null, cut: false }],
    },
    [
      { source: "driver", kind: "participant_turn_ended", ...tagged },
      { source: "driver", kind: "participant_text_final", ...tagged, text },
    ],
  ];
}

function fromModel(state: CascadeState, raw: Extract<CascadeRaw, { driver: "model" }>): Translated {
  const output = outputOf(state, raw.responseId);
  const live = output !== null && output.stage !== "cut";
  const procedureId = `reply:${raw.responseId}`;

  // The model's first answer, text or a call, is the provider beginning to produce the output.
  const started: readonly DriverEvent[] =
    output?.stage === "requested" ? startedEvents(output.outputId, output.step, true) : [];

  switch (raw.type) {
    case "text": {
      if (!live) return [state, []];
      const first = (output.submitted + output.unsent).trim() === "" && raw.text.trim() !== "";

      const words: readonly DriverEvent[] = first ? [wordsProduced(output.outputId)] : [];

      return [
        withOutput(state, raw.responseId, (current) => ({
          ...current,
          model: answering(current.model),
          // A single space joins two text items; an item without text adds nothing.
          unsent:
            current.unsent +
            (current.itemEnded && (current.submitted + current.unsent).trim() !== ""
              ? ` ${raw.text}`
              : raw.text),
          itemEnded: false,
        })),
        [...started, ...words, { source: "driver", kind: "acknowledgement", procedureId }],
      ];
    }

    case "item_ended":
      return live
        ? [withOutput(state, raw.responseId, (current) => ({ ...current, itemEnded: true })), []]
        : [state, []];
    case "tool_call":
      return [
        live
          ? withOutput(state, raw.responseId, (current) => ({
              ...current,
              model: answering(current.model),
            }))
          : state,
        [
          ...started,
          {
            source: "driver",
            kind: "tool_call",
            callId: raw.callId,
            name: raw.name,
            outputId: raw.responseId,
            step: output?.step ?? currentStep(state),
          },
        ],
      ];
    case "usage":
      return [
        output === null
          ? state
          : withOutput(state, raw.responseId, (current) => ({
              ...current,
              account: {
                provider: raw.provider,
                model: raw.model,
                inputTokens: raw.inputTokens,
                outputTokens: raw.outputTokens,
              },
            })),
        [],
      ];
    case "completed": {
      if (!live) return responseEnded(state, output);
      // The reply's whole text is known now, while synthesis may still stream: the Record keeps
      // it, as package 7 keeps a completed reply, so a restart before the end does not lose it.
      const text = (output.submitted + output.unsent).trim();

      const whole: readonly DriverEvent[] =
        text === ""
          ? []
          : [
              {
                source: "driver",
                kind: "output_text_final",
                outputId: output.outputId,
                step: output.step,
                text,
              },
            ];

      return [
        withOutput(state, raw.responseId, (current) => ({ ...current, model: "completed" })),
        [...whole, { source: "driver", kind: "acknowledgement", procedureId }],
      ];
    }

    case "failed":
      return live
        ? [state, [{ source: "driver", kind: "provider_failure", code: raw.code }]]
        : responseEnded(state, output);
  }
}

/**
 * The response a move cut ran on to its end (D17): once synthesis settled first, the model's
 * usage settles now, with its account or unknown usage; otherwise synthesis settles both.
 */
function responseEnded(state: CascadeState, output: CascadeOutput | null): Translated {
  if (output === null || output.keptResponse === null) return [state, []];

  const ended = withOutput(state, output.outputId, (current) => ({
    ...current,
    keptResponse: null,
  }));

  return output.keptResponse === "synthesis_settled"
    ? [ended, [usageEvent([modelUsageOf(output)], replyUsageOf(output))]]
    : [ended, []];
}

function fromOutput(
  state: CascadeState,
  raw: Extract<CascadeRaw, { driver: "output" }>,
): Translated {
  if (raw.type === "cleared") {
    const operation = state.pending.find(
      (pending) =>
        (pending.operation === "cancel_reply" && pending.outputId === raw.outputId) ||
        (pending.operation === "stop_output" && raw.outputId === null),
    );

    if (operation === undefined) return [state, []];

    return [state, [outcomeOf(operation, "done", false, null)]];
  }

  if (raw.type === "usage") return outputUsage(state, raw);
  const output = outputOf(state, raw.outputId);

  if (output === null || output.stage === "cut") return [state, []];

  switch (raw.type) {
    case "delivery_started":
      // A sentence has no model: synthesis producing its first audio is its start, and its
      // words are produced with it.
      return [
        withOutput(state, raw.outputId, (current) => ({ ...current, delivery: "started" })),
        output.stage === "requested"
          ? [...startedEvents(raw.outputId, output.step, false), ...sentenceWords(output)]
          : [],
      ];
    case "delivery_stopped":
      return [
        withOutput(state, raw.outputId, (current) => ({
          ...current,
          delivery: "stopped",
          playbackEndsAt: raw.playbackEndsAt,
        })),
        [
          {
            source: "driver",
            kind: "output_ended",
            outputId: raw.outputId,
            step: output.step,
            text: output.submitted.trim(),
          },
        ],
      ];
    case "failed":
      return [state, [{ source: "driver", kind: "provider_failure", code: raw.code }]];
  }
}

function answered(
  state: CascadeState,
  operation: PendingOperation["operation"],
  outputId: string | null,
  outcome: EndingOutcome,
  timedOut: boolean,
  warnings: readonly ResultWarning[] = [],
): Translated {
  const pending = state.pending.find(
    (candidate) => candidate.operation === operation && candidate.outputId === outputId,
  );

  if (pending === undefined) return [state, []];

  return [state, [outcomeOf(pending, outcome, timedOut, null, null, warnings)]];
}

/** An operation's outcome; the operation stops waiting in the outcome's own pass (track). */
function outcomeOf(
  operation: PendingOperation,
  outcome: EndingOutcome,
  timedOut: boolean,
  settlement: Settlement | null,
  commitId: string | null = null,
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

/** A sentence's words, produced as it starts: it is submitted whole. */
function sentenceWords(output: CascadeOutput): readonly DriverEvent[] {
  return output.submitted.trim() === "" ? [] : [wordsProduced(output.outputId)];
}

/** An output's first words: Cascade's outputs are its own, with no OpenAI reply (#1273). */
function wordsProduced(outputId: string): DriverEvent {
  return { source: "driver", kind: "output_words_produced", outputId, replyId: null };
}

function usageEvent(
  usage: readonly UsageEvidence[],
  output: OutputUsage | null = null,
): DriverEvent {
  return { source: "driver", kind: "usage_reported", usage, output };
}

/** An output started: it expects its model response's usage, if it asks the model, and its synthesis's. */
function startedEvents(outputId: string, step: string, replies: boolean): readonly DriverEvent[] {
  return [
    usageEvent([
      ...(replies ? [expectedUsage("language_model", outputId)] : []),
      expectedUsage("text_to_speech", outputId),
    ]),
    { source: "driver", kind: "output_started", outputId, step },
  ];
}

/**
 * The output driver is done with an output: its synthesis settles, and so does its model
 * response, if it asked the model, with the model's account or unknown usage. A response a move
 * cut that still runs on settles when it ends (`responseEnded`).
 */
function outputUsage(
  state: CascadeState,
  raw: Extract<CascadeRaw, { driver: "output"; type: "usage" }>,
): Translated {
  const output = outputOf(state, raw.outputId);
  const runsOn = output?.keptResponse === "running";
  const settlesModel = output?.replies === true && !runsOn;
  const model = settlesModel ? [modelUsageOf(output)] : [];

  const synthesis = settledUsage("text_to_speech", raw.outputId, {
    provider: raw.provider,
    model: raw.model,
    quantities: { input_text: raw.characters, output_audio: raw.audioMs },
  });

  return [
    runsOn
      ? withOutput(state, raw.outputId, (current) => ({
          ...current,
          keptResponse: "synthesis_settled",
        }))
      : state,
    [usageEvent([...model, synthesis], settlesModel ? replyUsageOf(output) : null)],
  ];
}

/** The output its model response settles, with the model's output tokens, unknown without one. */
function replyUsageOf(output: CascadeOutput): OutputUsage {
  return { outputId: output.outputId, outputTokens: output.account?.outputTokens ?? null };
}

/** An output's model response settled: the model's account of it, or unknown usage. */
function modelUsageOf(output: CascadeOutput): UsageEvidence {
  const account = output.account;

  return settledUsage(
    "language_model",
    output.outputId,
    account === null
      ? null
      : {
          provider: account.provider,
          model: account.model,
          quantities: { input_text: account.inputTokens, output_text: account.outputTokens },
        },
  );
}

function releaseOutcome(status: ReleaseStatus): EndingOutcome {
  return status === "ok" ? "done" : status;
}

/** A response that answers is streaming, unless it already ended: progress only moves on. */
function answering(model: ModelProgress): ModelProgress {
  return model === "completed" ? model : "streaming";
}
