/**
 * Realtime's Carry out (S4): the only place driver commands come from (R9). In each pass it
 * reacts to the pass's event, adopts the Design's view, applies the moves, then the directives,
 * runs the one procedure in progress as far as its waits allow, and, with no procedure running,
 * brings the session to the current view (X5).
 *
 * - E0: the first view sets up the call: the call is created with the session it asks for.
 * - X1, D8: OpenAI starts the automatic reply at the turn's end, from the view it already has;
 *   the Design's new view reaches the session after it, for the next reply. A `speak` proposed in
 *   that pass acts on the reply already started: it waits for it.
 * - X2: a reply the Performer did not ask for may play only in an automatic step, while live,
 *   with no procedure running other than one waiting for that reply; any other is cancelled
 *   before it is heard, and so is one of a procedure that was pre-empted, or one already cut.
 * - X3, D9: every turn detection keeps `interrupt_response` off, as package 7's does: OpenAI cuts
 *   nothing when the participant starts speaking, and the Run's interruption setting decides.
 *   When it allows interruption, speech over the interviewer has Carry out cut the output playing
 *   (its reply cancelled, its audio cleared), the Record marks it cut, and the commit is a normal
 *   turn. When it does not, nothing is cut: Translate marks the commit ignored, the reply OpenAI
 *   may start on its own from it is cancelled before it is heard (OpenAI may also start none,
 *   since with `interrupt_response` off its turn detection may fail to create a response while
 *   the model is responding), and once its transcription came back, with words or failed, the
 *   item is deleted from OpenAI's conversation, so no later reply hears it. The deletion waits for
 *   the transcription so that the Record keeps the words. In closing, input is closed and nothing
 *   is cut.
 * - X4: every tool call is answered at once with package 7's fixed output, before any next reply.
 *   A reply Carry out asks for keeps the tools of the session OpenAI acknowledged: every update
 *   is acknowledged before a procedure asks, and none goes out until OpenAI creates the reply.
 * - X5, D13, D17: one procedure at a time, written as data. A `speak` that cuts cuts what is in
 *   flight at once (the move wins) and pre-empts; one that lets the output finish waits for it.
 *   An automatic reply OpenAI started at a turn's end and has not reported yet is in flight too:
 *   the move cuts it when it arrives, as Cascade cuts the one it started in that pass (X1).
 *   A session update is built when its step runs, from the view current then.
 * - Output stages: each reply Carry out asks for is an output from then on, requested, with its
 *   procedure's id as its identity (the closing's, the one the Lifecycle names, filed under
 *   `closing`, D28); it has started once OpenAI creates it.
 * - B3: a view that changes while a procedure runs, such as a task's result folded in as a note,
 *   disturbs nothing: it reaches the session with the procedure's next update, its restore.
 * - X6, D5: the closing removes the tools, closes input, commits the last words, lets what is in
 *   flight play to its end, then has the model repeat the farewell (closing.ts). No closing cuts
 *   the interviewer.
 * - X8: each acknowledgement wait sets a `Wait` timer on the clock.
 * - X9: Stop's cut follows in the pass: Ending cancels the reply being produced and clears what
 *   the browser still plays.
 * - R10: none of this is a design's: every design gets the same interruption, tool answering,
 *   closing and Ending.
 * - D25: the view's reply mode and tools are read through their capabilities' modules.
 * - Ending: input closes, nothing new starts, and each operation becomes its commands and waits
 *   for its answer, as package 7's Ending translation sends them (`session.ts`). From then on a
 *   lost side connection no longer fails the Run, speech no longer counts as the last answer once
 *   the settlement closed input, and a close after the release is expected (D22).
 * - The last answer, as package 7's input closure settles it: speech still buffered is committed;
 *   with none, the answer committed before Ending whose transcript has not arrived is the last
 *   one, and nothing is committed. With neither, the buffer is still committed, and the call is
 *   not held for it: an item it creates counts only when participant speech started since the
 *   last commit (Translate, #1244). While either is still to be heard over the side connection,
 *   the call stays up: it is hung up once settling has an outcome, as package 7 releases the
 *   session once its final input settled. A `Wait` bounds that wait at package 7's drain
 *   checkpoint, 9 s after Ending started (X8, D26): its expiry fails the settlement, timed out,
 *   and the call is hung up with the answer still pending, as package 7 releases the session at
 *   that checkpoint, leaving the last second of Ending's cutoff (D19) for the hang-up's answer.
 *   Should the Run end first, the call is hung up then. The release reports, as it starts, that
 *   the side connection may have missed events (D22).
 *
 * Piece: executions/realtime
 * Implements: S4, R9, X1, X2, X3, X4, X5, X6, X9, D5, D8, D9, D13, D17, D28, R10, E0, D25, B3, D22
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */
import { repliesAutomatically } from "../../capabilities/automaticReply.ts";
import type { Directive } from "../contract/directives.ts";
import type { DriverEvent, ResultWarning } from "../contract/events.ts";
import type { SpeechMove } from "../contract/moves.ts";
import type { CarryOutInput, ClockRequest, CutOutput } from "../contract/performer.ts";
import type { View } from "../contract/view.ts";
import { closingProcedure, closingResponse, closingStep } from "./closing.ts";
import type { ClientEvent, RealtimeCommand, SessionConfig, SessionUpdate } from "./messages.ts";
import {
  moveProcedure,
  procedureEventId,
  replyProcedure,
  sameSession,
  sessionFor,
  snapshotOf,
} from "./procedures.ts";
import {
  awaitedSettlement,
  inFlight,
  lastAnswerTimer,
  outputOf,
  waitTimer,
  withOutput,
  type Intent,
  type Procedure,
  type ProcedureStep,
  type RealtimeOutput,
  type RealtimeState,
  type Turns,
  type ViewSnapshot,
  type Wait,
} from "./state.ts";

export type Work = Readonly<{
  state: RealtimeState;
  commands: readonly RealtimeCommand[];
  clock: readonly ClockRequest[];
  cut: readonly CutOutput[];
  warnings: readonly ResultWarning[];
}>;

/** The fixed output every tool call is answered with: package 7's (`conversing.ts`). */
const toolAnswer = "{}";

/**
 * How long after Ending starts a held release waits for the words that settle the last answer:
 * package 7's drain checkpoint (`drainCheckpointPeriodMs` in its
 * `interviewFinalizationModel.ts`, deleted at #1080), which released the session with its final
 * input still pending. It leaves the last second of Ending's cutoff (D19) for the hang-up's
 * answer.
 */
export const lastAnswerWaitMs = 9_000;

export function carryOut(state: RealtimeState, input: CarryOutInput): Work {
  const start: Work = {
    state: input.phase === "live" && !state.wentLive ? { ...state, wentLive: true } : state,
    commands: [],
    clock: [],
    cut: [],
    warnings: [],
  };

  const created =
    input.event === null && state.view === null && input.view !== null
      ? createCall(start, input.view)
      : start;

  const reacted = reactToEvent(created, input);
  const adopted = adoptView(reacted, input.view, input.phase);
  const moved = input.moves.reduce(applyMove, adopted);

  const directed = input.directives.reduce(
    (work, directive) => applyDirective(work, directive, input.phase, input.now),
    moved,
  );

  return releaseWhenHeard(
    syncView(runProcedures(directed, input.phase, input.now), input.phase),
    input.phase,
  );
}

/** E0: the call is created with the session the first view asks for. */
function createCall(work: Work, view: View): Work {
  const session = sessionFor(view, "current", work.state.settings);

  return {
    ...work,
    state: { ...work.state, view, sent: session, applied: snapshotOf(view, session) },
    commands: [...work.commands, { driver: "call", op: "create", session }],
  };
}

function reactToEvent(work: Work, input: CarryOutInput): Work {
  const event: DriverEvent | null = input.event;

  if (event === null) return work;
  const live = input.phase === "live" && !work.state.inputClosed;

  switch (event.kind) {
    case "participant_started_speaking":
      // Speech over the interviewer cuts the output playing when the Run allows interruption
      // (X3); OpenAI does not, since `interrupt_response` is off (D9).
      return live && work.state.settings.interruption === "allowed"
        ? work.state.outputs
            .filter((output) => inFlight(output) && output.audio === "playing")
            .reduce((current, output) => cutOutput(current, output.outputId), work)
        : work;
    case "participant_turn_ended": {
      // A commit spoken over the interviewer is no turn: a reply OpenAI starts from it is
      // cancelled (D9). Any other ends the wait for one.
      if (event.ignored) return { ...work, state: { ...work.state, ignoringReply: true } };
      const counted = { ...work, state: { ...work.state, ignoringReply: false } };

      // OpenAI starts the reply on its own, from the session it has acknowledged (X1).
      return live && work.state.applied?.automatic === true && work.state.running === null
        ? expecting(counted, true)
        : counted;
    }

    case "participant_text_final":
      // The words of an ignored commit are in the Record: OpenAI's conversation loses them (D9).
      return event.ignored && (input.phase === "live" || input.phase === "closing")
        ? side(work, {
            type: "conversation.item.delete",
            event_id: `ignored.${event.commitId}`,
            item_id: event.commitId,
          })
        : work;
    case "output_started":
      return admitReply(work, event.outputId, live);
    case "tool_call":
      return input.phase === "live" || input.phase === "closing"
        ? side(work, {
            type: "conversation.item.create",
            event_id: `answer.${event.callId}`,
            item: { type: "function_call_output", call_id: event.callId, output: toolAnswer },
          })
        : work;
    case "execution_connected":
      return work.state.releaseOnConnect
        ? send(
            { ...work, state: { ...work.state, releaseOnConnect: false } },
            { driver: "call", op: "hang_up", callId: work.state.callId },
          )
        : work;
    case "acknowledgement":
    case "connection_lost":
    case "ending_operation_outcome":
    case "output_ended":
    case "output_played":
    case "output_text_final":
    case "output_words_produced":
    case "participant_words_heard":
    case "provider_failure":
    case "usage_reported":
      return work;
  }
}

/**
 * X2: a reply OpenAI started on its own may play only while live: the one a turn's end in an
 * automatic step started, or one in an automatic step with no procedure running. A reply of a
 * procedure no longer running, or one already cut, may not play either. Any other is cancelled
 * before it is heard. The automatic reply a move cut before OpenAI reported it is cut now, and
 * the Record marks it cut, as Cascade's (D17).
 */
function admitReply(work: Work, outputId: string, live: boolean): Work {
  const output = outputOf(work.state, outputId);

  if (output === null) return work;
  const running = work.state.running;

  if (output.stage === "cut") return cancel(work, output, "unexpected");

  if (output.requestedBy !== null)
    return output.requestedBy === running?.procedureId ? work : cancel(work, output, "unexpected");

  if (live && work.state.expectingAutomatic && work.state.cutAutomatic)
    return cutOutput(expecting(work, false), output.outputId);

  // The reply an ignored commit started is no answer to it (D9).
  if (!work.state.expectingAutomatic && work.state.ignoringReply)
    return cancel(
      { ...work, state: { ...work.state, ignoringReply: false } },
      output,
      "unexpected",
    );
  const view = work.state.view;

  const expected =
    live &&
    (work.state.expectingAutomatic ||
      (running === null && view !== null && repliesAutomatically(view)));

  return expected ? expecting(work, false) : cancel(work, output, "unexpected");
}

/**
 * OpenAI's automatic reply is now expected, for a turn that just ended, or no longer is: either
 * way no move has cut it yet.
 */
function expecting(work: Work, expectingAutomatic: boolean): Work {
  return { ...work, state: { ...work.state, expectingAutomatic, cutAutomatic: false } };
}

function adoptView(work: Work, view: View | null, phase: CarryOutInput["phase"]): Work {
  if (view === null || (phase !== "starting" && phase !== "live")) return work;

  return { ...work, state: { ...work.state, view } };
}

function applyMove(work: Work, move: SpeechMove): Work {
  if (move.kind === "cut") return cutOutput(work, move.outputId);

  // Realtime's only speech source is the model's reply.
  if (move.source.kind !== "model") return work;

  if (move.inFlight === "finish") return queue(work, [...work.state.queued, { kind: "reply" }]);
  // The move wins: what is in flight is cut now, the automatic reply OpenAI is starting when it
  // arrives, and the move pre-empts any procedure.
  const cut = cutInFlight(abandonProcedures(work));

  return queue({ ...cut, state: { ...cut.state, cutAutomatic: cut.state.expectingAutomatic } }, [
    { kind: "move" },
  ]);
}

function applyDirective(
  work: Work,
  directive: Directive,
  phase: CarryOutInput["phase"],
  now: number,
): Work {
  if (directive.kind === "close_input") {
    const closed = abandonProcedures({
      ...work,
      state: {
        ...work.state,
        inputClosed: true,
        expectingAutomatic: false,
        cutAutomatic: false,
        closingOutputId: directive.closingOutputId,
      },
    });

    // No closing cuts the interviewer: what is in flight plays to its end (D5).
    return queue(closed, [{ kind: "closing", farewell: directive.farewell }]);
  }

  // Ending: nothing new starts, what was running stops waiting, and input is closed.
  const ending = phase === "ending" || phase === "ended";

  const stopped = ending
    ? abandonProcedures({ ...work, state: { ...work.state, inputClosed: true, ending: true } })
    : work;

  const { directiveId, operation } = directive;

  const waiting = (outputId: string | null, next: Work, itemId: string | null = null): Work => ({
    ...next,
    state: {
      ...next.state,
      pending: [...next.state.pending, { directiveId, operation, outputId, itemId }],
    },
  });

  switch (operation) {
    case "cancel_reply": {
      const output =
        directive.outputId === null ? null : outputOf(stopped.state, directive.outputId);

      if (output === null) return stopped;
      const marked = markCut(stopped, output.outputId, true);

      // A reply only asked for is cancelled when OpenAI creates it (X2), which answers this; if
      // the call ends first, it never plays, and the call's end answers it.
      return waiting(
        output.outputId,
        output.responseId === null
          ? marked
          : side(marked, {
              type: "response.cancel",
              event_id: directiveId,
              response_id: output.responseId,
            }),
      );
    }

    case "stop_output": {
      const playing = stopped.state.outputs.filter((output) => output.audio === "playing");

      const marked = playing.reduce(
        (current, output) => markCut(current, output.outputId, true),
        stopped,
      );

      return waiting(
        null,
        side(marked, { type: "output_audio_buffer.clear", event_id: directiveId }),
      );
    }

    case "settle_last_answer": {
      // Automatic turns stop, then what was heard is committed (package 7's input closure). With
      // no speech buffered, an answer committed and not yet transcribed is the last one: nothing
      // is committed, and its transcript settles it, as package 7 waits for its held answer.
      const held = stopped.state.buffered === null ? stopped.state.awaitingTranscript : null;
      const eventId = `${directiveId}.turns`;

      const turnsOff = side(
        {
          ...stopped,
          state: {
            ...stopped.state,
            committing: held === null || stopped.state.committing,
            endingClosedInput: true,
            updates: [...stopped.state.updates, { eventId, snapshot: null }],
          },
        },
        {
          type: "session.update",
          event_id: eventId,
          session: { type: "realtime", audio: { input: { turn_detection: null } } },
        },
      );

      return held === null
        ? waiting(
            null,
            side(turnsOff, { type: "input_audio_buffer.commit", event_id: directiveId }),
          )
        : waiting(null, turnsOff, held);
    }

    case "discard_later_input":
      return waiting(
        null,
        side(stopped, { type: "input_audio_buffer.clear", event_id: directiveId }),
      );
    case "release_session": {
      const callId = stopped.state.callId;

      // Events the side connection may have missed are reported as the release starts, as
      // package 7's release reports them, so the warning holds whether or not the hang-up answers.
      const releasing: Work = {
        ...stopped,
        state: { ...stopped.state, released: true },
        warnings: stopped.state.observationGap
          ? [...stopped.warnings, "provider_observation_gap"]
          : stopped.warnings,
      };

      // With no side connection, as after a restart, the awaited words cannot arrive. Otherwise
      // the release waits for them, until package 7's drain checkpoint (X8).
      const awaited = awaitedSettlement(releasing.state);

      if (callId !== null && releasing.state.sideOpen && awaited !== null)
        return clock(
          waiting(null, {
            ...releasing,
            state: { ...releasing.state, releaseHeld: awaited.directiveId },
          }),
          { kind: "set", timer: lastAnswerTimer(awaited.directiveId), at: now + lastAnswerWaitMs },
        );

      return waiting(
        null,
        send(
          callId === null
            ? { ...releasing, state: { ...releasing.state, releaseOnConnect: true } }
            : releasing,
          { driver: "call", op: "hang_up", callId },
        ),
      );
    }
  }
}

/**
 * The call a release kept up for the last answer is hung up once settling it has an outcome, the
 * wait's expiry included, or once the Run has ended; the wait is over either way.
 */
function releaseWhenHeard(work: Work, phase: CarryOutInput["phase"]): Work {
  const held = work.state.releaseHeld;

  if (held === null) return work;
  const ended = phase === "ended" || phase === "delivered";
  const settling = work.state.pending.some((pending) => pending.directiveId === held);

  if (settling && !ended) return work;

  return clock(
    send(
      { ...work, state: { ...work.state, releaseHeld: null } },
      { driver: "call", op: "hang_up", callId: work.state.callId },
    ),
    { kind: "clear", timerId: lastAnswerTimer(held).id },
  );
}

// Procedures: one at a time, run as far as their waits allow.

function runProcedures(work: Work, phase: CarryOutInput["phase"], now: number): Work {
  let current = work;

  for (let guard = 0; guard < 64; guard += 1) {
    const running = current.state.running;

    if (running === null) {
      if (phase !== "live" && phase !== "closing") return current;
      const [next, ...rest] = current.state.queued;

      if (next === undefined) return current;
      current = startIntent(queue(current, rest), next);
      continue;
    }

    const step = running.steps[running.next];

    if (step === undefined) {
      current = { ...current, state: { ...current.state, running: null } };
      continue;
    }

    if (step.kind !== "await") {
      current = perform(
        withRunning(current, { ...running, next: running.next + 1 }),
        step,
        running,
      );
      continue;
    }

    if (!satisfied(current.state, running, step.wait)) {
      if (step.timeoutMs === null || running.armed) return current;

      return clock(withRunning(current, { ...running, armed: true }), {
        kind: "set",
        timer: waitTimer(running.procedureId, step.wait),
        at: now + step.timeoutMs,
      });
    }

    const passed = running.armed ? clearWait(current, running) : current;
    current = withRunning(passed, { ...running, next: running.next + 1, armed: false });
  }

  throw new Error("a procedure did not reach a wait");
}

function startIntent(work: Work, intent: Intent): Work {
  if (intent.kind === "closing") return withRunning(work, closingProcedure(intent.farewell));
  const procedures = work.state.procedures + 1;
  const procedureId = `${intent.kind}-${String(procedures)}`;
  const numbered = { ...work, state: { ...work.state, procedures } };

  return withRunning(
    numbered,
    intent.kind === "move" ? moveProcedure(procedureId) : replyProcedure(procedureId),
  );
}

/** One of a procedure's sending steps, its event id its procedure's and its position. */
function perform(work: Work, step: Exclude<ProcedureStep, { kind: "await" }>, by: Procedure): Work {
  const eventId = procedureEventId(by.procedureId, by.next);
  const view = work.state.view;

  switch (step.kind) {
    case "update":
      if (view === null) return work;
      const session = sessionFor(view, step.turns, work.state.settings);

      return sendUpdate(
        work,
        eventId,
        session,
        step.turns === "closed" ? null : snapshotOf(view, session),
        step.turns,
      );
    case "respond":
      // Every update was acknowledged before a procedure asks for its reply, and none goes out
      // until OpenAI creates it: the reply starts from the session OpenAI has (X4), in the step
      // current now.
      return view === null
        ? work
        : owned(
            side(
              requested(work, by.procedureId, by.procedureId, {
                step: view.stepLabel,
                offered: work.state.applied?.offered ?? [],
              }),
              {
                type: "response.create",
                event_id: eventId,
                response: { metadata: { runtime_operation_id: by.procedureId } },
              },
            ),
            eventId,
          );
    case "respond_closing":
      return owned(
        side(
          requested(work, work.state.closingOutputId ?? by.procedureId, by.procedureId, {
            step: closingStep,
            offered: [],
          }),
          closingResponse(eventId, step.sentence),
        ),
        eventId,
      );
    case "commit_input":
      return work.state.buffered === null
        ? work
        : owned(
            side(
              { ...work, state: { ...work.state, committing: true } },
              { type: "input_audio_buffer.commit", event_id: eventId },
            ),
            eventId,
          );
  }
}

function satisfied(state: RealtimeState, procedure: Procedure, wait: Wait): boolean {
  switch (wait) {
    case "idle":
      return !state.expectingAutomatic && !state.outputs.some(inFlight);
    case "updates_acknowledged":
      return state.updates.length === 0;
    case "settled":
      return !state.outputs.some((output) => output.generating);
    case "created":
      return state.outputs.some(
        (output) => output.requestedBy === procedure.procedureId && output.responseId !== null,
      );
    case "input_settled":
      return !state.committing;
  }
}

/**
 * With no procedure running, the session follows the current view (X5): a view the Design
 * changed reaches OpenAI at once, for the next reply (D8).
 */
function syncView(work: Work, phase: CarryOutInput["phase"]): Work {
  const view = work.state.view;

  if (phase !== "live" || view === null || work.state.running !== null) return work;
  const session = sessionFor(view, "current", work.state.settings);

  if (sameSession(work.state.sent, session)) return work;
  const syncs = work.state.syncs + 1;

  return sendUpdate(
    { ...work, state: { ...work.state, syncs } },
    `view.${String(syncs)}`,
    session,
    snapshotOf(view, session),
    "current",
  );
}

/**
 * Sends a session update unless the session already is what it asks for, and records it as
 * waiting for its acknowledgement, with the view it gives the provider.
 */
function sendUpdate(
  work: Work,
  eventId: string,
  session: SessionConfig,
  snapshot: ViewSnapshot | null,
  turns: Turns,
): Work {
  if (sameSession(work.state.sent, session)) return work;

  // The closing's update stops automatic turns and removes the tools (package 7's closing).
  const update: SessionUpdate =
    turns === "closed"
      ? {
          type: "session.update",
          event_id: eventId,
          session: {
            type: "realtime",
            tools: [],
            tool_choice: "none",
            audio: { input: { turn_detection: null } },
          },
        }
      : {
          type: "session.update",
          event_id: eventId,
          session: {
            type: "realtime",
            instructions: session.instructions,
            tools: session.tools,
            tool_choice: "auto",
            audio: { input: { turn_detection: session.turnDetection } },
          },
        };

  const sent = side(
    {
      ...work,
      state: {
        ...work.state,
        sent: session,
        updates: [...work.state.updates, { eventId, snapshot }],
      },
    },
    update,
  );

  return owned(sent, eventId);
}

function abandonProcedures(work: Work): Work {
  const running = work.state.running;
  const cleared = running === null ? work : clearWait(work, running);

  return { ...cleared, state: { ...cleared.state, running: null, queued: [] } };
}

function queue(work: Work, queued: RealtimeState["queued"]): Work {
  return { ...work, state: { ...work.state, queued } };
}

function withRunning(work: Work, running: Procedure): Work {
  return { ...work, state: { ...work.state, running } };
}

/**
 * A reply Carry out asks for is an output from then on, requested, with the identity, step and
 * tools it keeps once OpenAI creates it (the output stages every execution reports).
 */
function requested(
  work: Work,
  outputId: string,
  procedureId: string,
  from: Readonly<{ step: string; offered: readonly string[] }>,
): Work {
  const output: RealtimeOutput = {
    outputId,
    responseId: null,
    step: from.step,
    offered: from.offered,
    stage: "requested",
    generating: false,
    audio: "none",
    transcript: "",
    requestedBy: procedureId,
  };

  return { ...work, state: { ...work.state, outputs: [...work.state.outputs, output] } };
}

/** Notes a command's event id as the running procedure's, so an error naming it fails it. */
function owned(work: Work, eventId: string): Work {
  const running = work.state.running;

  return running === null
    ? work
    : withRunning(work, { ...running, sent: [...running.sent, eventId] });
}

function clearWait(work: Work, procedure: Procedure): Work {
  const step = procedure.steps[procedure.next];

  if (step?.kind !== "await" || !procedure.armed) return work;

  return clock(work, { kind: "clear", timerId: waitTimer(procedure.procedureId, step.wait).id });
}

function send(work: Work, command: RealtimeCommand): Work {
  return { ...work, commands: [...work.commands, command] };
}

function side(work: Work, event: ClientEvent): Work {
  return send(work, { driver: "side", event });
}

function clock(work: Work, request: ClockRequest): Work {
  return { ...work, clock: [...work.clock, request] };
}

// Cuts (the move wins, Ending's cancel) and cancellations (X2).

function cutInFlight(work: Work): Work {
  return work.state.outputs
    .filter(inFlight)
    .reduce((current, output) => cutOutput(current, output.outputId), work);
}

/** Stops an output wherever it got, and marks it cut for the Record. */
function cutOutput(work: Work, outputId: string): Work {
  const output = outputOf(work.state, outputId);

  if (output === null || !inFlight(output)) return work;

  return markCut(cancel(work, output, "cut"), outputId, true);
}

/**
 * Cancels what OpenAI still produces of an output and clears its audio, when it plays or is
 * about to: `output_audio_buffer.clear` clears whatever plays, so never another output's.
 */
function cancel(work: Work, output: RealtimeOutput, why: "cut" | "unexpected"): Work {
  const responseId = output.responseId;
  // A reply only asked for has nothing at OpenAI yet: it is cancelled when created (X2).
  const cleared = responseId === null ? work : stopResponse(work, output, responseId, why);

  return why === "unexpected" ? markCut(cleared, output.outputId, false) : cleared;
}

function stopResponse(
  work: Work,
  output: RealtimeOutput,
  responseId: string,
  why: "cut" | "unexpected",
): Work {
  const cancelled = output.generating
    ? side(work, {
        type: "response.cancel",
        event_id: `${why}.${responseId}`,
        response_id: responseId,
      })
    : work;

  const otherPlaying = work.state.outputs.some(
    (other) => other.outputId !== output.outputId && other.audio === "playing",
  );

  const audible = output.audio === "playing" || (output.audio === "none" && !otherPlaying);

  return audible
    ? side(cancelled, { type: "output_audio_buffer.clear", event_id: `clear.${responseId}` })
    : cancelled;
}

/** The output is cut: its stage, and the Record's mark when it was ever to be heard. */
function markCut(work: Work, outputId: string, record: boolean): Work {
  const output = outputOf(work.state, outputId);

  if (output === null || output.stage === "cut") return work;
  const state = withOutput(work.state, outputId, (current) => ({ ...current, stage: "cut" }));

  return {
    ...work,
    state,
    cut: record
      ? [...work.cut, { outputId, step: output.step, text: output.transcript }]
      : work.cut,
  };
}
