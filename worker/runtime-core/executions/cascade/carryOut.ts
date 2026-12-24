/**
 * Cascade's Carry out (S4): the only place driver commands come from. In each pass it reacts
 * to the pass's event, adopts the Design's view, applies the moves, then the directives, runs the
 * one procedure in progress as far as it can, times the outputs whose speech completed, and sets
 * the input gate.
 *
 * - Cascade owns the whole turn loop: no provider replies on its own. Its replies are automatic
 *   or gated, as the design declares: automatic, a counted turn's end while live asks the model
 *   for the reply, with the conversation so far; gated, nothing does, and only the Design's
 *   `speak` asks for a reply.
 * - An observation (`observe`) asks the decision model the Design's typed questions, silently,
 *   with the view's instructions and the active step's conversation alone, each participant turn
 *   on its own: the turns from where the view's step last changed, the call's start on the first
 *   step, so its prompts, one asked again included, and the participant's turns on it, and no
 *   earlier step's. No output, nothing the page plays, and the recognition stream keeps hearing
 *   the participant whatever the interruption setting. One is awaited at a time, bounded on the
 *   clock by a 3 s `Wait` named by its id, the one clock on it: its expiry fails the Run, and the
 *   release that follows stops what the driver still asks. Speech that counts cancels it at once,
 *   and so does every way out of live: the closing, Ending, and the Run's end. Its wait goes with
 *   it, whichever way it stops being awaited, its answer included.
 * - One procedure at a time, as data: a reply or the closing lets what is in flight be
 *   heard, then asks for its output, which the page starts at once, and waits until it starts,
 *   bounded by a `Wait`: a reply with the model's first event, the farewell with its first
 *   audio. A reply's request carries the view's instructions as written, the conversation and,
 *   once the participant has said something, the view's tools.
 * - The opening offers no tools: a reply whose conversation holds no words of the participant yet
 *   is offered none, so the model cannot call `finish` before the participant has spoken, as
 *   Gemini Live once did (#114). Every reply after their first words is offered the view's tools,
 *   one that takes the place of a cut or dropped opening included. Each output records the tools
 *   its own request offered.
 * - An output's speech complete, Carry out sends its end to the page and sets its `PlaybackEnd`
 *   timer at the playhead's end, which is the output played.
 * - The Run's interruption setting decides.
 *   - Allowed: the recognition stream hears the participant for the whole live phase, a fresh one
 *     after each turn's end, and speech over the agent cuts every output in flight at once: its
 *     reply and speech stop, the page clears it, and the Record and the conversation keep the words
 *     heard by then, by the playhead and its speech's timestamps.
 *   - Whatever cuts an output, Carry out reports how much of it was delivered, for the Design:
 *     whether its audio had started playing by the cut, for how long, the words heard, and whether
 *     its speech gave word timings. An output cut before its audio started was not heard: the
 *     Record files no cut for it when speech cut it.
 *   - Not allowed: the input gate is closed while an output is in flight or a reply is on its way,
 *     and the recognition stream with it; it opens again a cushion after the agent's output played
 *     (`GateOpen`, on the one clock), with a fresh recognition stream. Carry out cuts nothing;
 *     Translate marks speech that still reaches a stream over the agent ignored.
 * - A tool call ends the model's reply, so there is nothing to answer.
 * - The closing closes input, lets what is in flight play to its end, then says the
 *   farewell word for word, filed under `closing`, straight to speech with no model. With no
 *   farewell there is nothing to say. No closing cuts the agent.
 * - Ending: input closes and nothing new starts; the page's audio stops reaching the recognition
 *   stream, which stays open so that settling the last answer can finalize it, and each operation
 *   goes to the driver: the reply cancelled and the page's playback cleared, the last answer
 *   finalized, and the release closing every stream and the page's attachment, its last control
 *   message saying how the media ends. The release waits for the finalization, which closing the
 *   recognition stream would lose, until it has an outcome, bounded on the clock.
 *
 * Piece: executions/cascade
 * Implements: S4
 */
import type { Directive, Farewell } from "../contract/directives.ts";
import type { DriverEvent, ResultWarning } from "../contract/events.ts";
import type { ObservationQuestions, SpeechMove } from "../contract/moves.ts";
import type { CarryOutInput, ClockRequest, CutDelivery, CutOutput } from "../contract/performer.ts";
import type { View } from "../contract/view.ts";
import type { CascadeCommand } from "./messages.ts";
import {
  gateTimer,
  heardText,
  lastAnswerTimer,
  inFlight,
  observationTimer,
  outputOf,
  playbackTimer,
  playing,
  waitTimer,
  withOutput,
  withTurn,
  type CascadeOutput,
  type CascadeState,
  type Intent,
  type Procedure,
} from "./state.ts";

export type Work = Readonly<{
  state: CascadeState;
  commands: readonly CascadeCommand[];
  clock: readonly ClockRequest[];
  cut: readonly CutOutput[];
  delivered: readonly CutDelivery[];
  warnings: readonly ResultWarning[];
}>;

/** How long an output may take to start once asked for. */
const outputStartMs = 15_000;

/**
 * How long an observation may take to be answered, the one clock on it: its expiry fails the Run,
 * and the release that follows stops whatever the driver still asks.
 */
const observationWaitMs = 3_000;

/**
 * How long after the agent's output played the input gate opens again, when the participant may
 * not interrupt: the page plays behind a short jitter buffer, which drains first.
 */
const gateCushionMs = 180;

/**
 * How long a release held for the last answer waits for the speech-to-text's finalization, Soniox's
 * `finalize` or Gradium's `flush`: each settles the audio it already has well within a second, and
 * the bound keeps Ending well inside its cutoff. Its expiry fails the settlement, timed out,
 * and the release goes.
 */
const lastAnswerWaitMs = 5_000;

/** The step label the closing's outputs are filed under: closing is a Lifecycle phase. */
const closingStep = "closing";

export function carryOut(state: CascadeState, input: CarryOutInput): Work {
  const start: Work = { state, commands: [], clock: [], cut: [], delivered: [], warnings: [] };
  const live = goLive(start, input.phase);
  const reacted = reactToEvent(live, input);
  const adopted = adoptView(reacted, input.view, input.phase);
  const moved = input.moves.reduce((work, move) => applyMove(work, move, input.now), adopted);

  const directed = input.directives.reduce(
    (work, directive) => applyDirective(work, directive, input.phase, input.now),
    moved,
  );

  const observing = boundObservation(leaveObservation(directed, input.phase));

  return releaseWhenSettled(
    setGate(timePlayback(runProcedures(observing, input.phase, input.now)), input.phase, input.now),
    input.phase,
  );
}

function goLive(work: Work, phase: CarryOutInput["phase"]): Work {
  return phase === "live" && !work.state.wentLive ? withState(work, { wentLive: true }) : work;
}

function reactToEvent(work: Work, input: CarryOutInput): Work {
  const event: DriverEvent | null = input.event;

  if (event === null) return work;
  const live = input.phase === "live" && !work.state.inputClosed;

  switch (event.kind) {
    case "participant_started_speaking": {
      // Speech that counts, whatever the interruption, stops the observation awaited: its
      // answers would judge a turn the participant is still adding to.
      const resumed = live && !event.ignored ? stopObservation(work) : work;

      // Allowed, speech over the agent cuts every output in flight at once: one the page
      // never heard from is never recorded.
      return live && resumed.state.settings.interruption === "allowed"
        ? resumed.state.outputs
            .filter(inFlight)
            .reduce(
              (current, output) =>
                markCut(current, output.outputId, input.now, output.startsAt !== null),
              resumed,
            )
        : resumed;
    }

    case "participant_turn_ended": {
      // A commit spoken over the agent is no turn: nothing answers it.
      if (event.ignored || !live) return work;
      // Allowed, a fresh recognition stream hears the next turn.
      const rotated =
        work.state.settings.interruption === "allowed" && work.state.listening
          ? listen(work)
          : work;

      // Gated, no reply starts unless the Design asks for one.
      if (work.state.replies === "gated") return rotated;

      return work.state.queued.some((intent) => intent.kind === "reply")
        ? rotated
        : withState(rotated, { queued: [...rotated.state.queued, { kind: "reply" }] });
    }

    case "acknowledgement":
    case "connection_lost":
    case "ending_operation_outcome":
    case "execution_connected":
    case "input_gate_opened":
    // Translate settled the observation it answers; its wait goes at the end of the pass.
    case "observation_result":
    case "output_audio_complete":
    case "output_cut":
    case "output_ended":
    case "output_played":
    case "output_started":
    case "output_text_final":
    case "output_words_produced":
    case "participant_text_final":
    case "participant_words_heard":
    case "provider_failure":
    // A tool call ends the model's reply; nothing waits for its answer.
    case "tool_call":
    case "usage_reported":
      return work;
  }
}

/**
 * The Design's view is adopted. When its step changes, the active step's conversation starts where
 * the conversation now ends: the turn that moved the step on is the earlier step's, and the first
 * step's starts with the call.
 */
function adoptView(work: Work, view: View | null, phase: CarryOutInput["phase"]): Work {
  if (view === null || (phase !== "starting" && phase !== "live")) return work;

  return withState(
    work,
    work.state.view?.stepLabel === view.stepLabel
      ? { view }
      : { view, stepFrom: work.state.history.length },
  );
}

function applyMove(work: Work, move: SpeechMove, now: number): Work {
  switch (move.kind) {
    case "cut": {
      const output = outputOf(work.state, move.outputId);

      return output === null || !inFlight(output) ? work : markCut(work, move.outputId, now);
    }

    case "speak":
      return withState(work, { queued: [...work.state.queued, { kind: "reply" }] });
    case "observe":
      return observe(work, move.observationId, move.questions, now);
  }
}

// Observations: one awaited at a time, silent, bounded on the clock.

/**
 * The decision model is asked the questions, with the view's instructions and the active step's
 * conversation, in place of any observation still awaited, and the answer is awaited for at most
 * 3 s, the one bound on it. Once input closed, nothing is asked.
 *
 * Known limit: the active step's conversation is sent whole, with no cap on its turns. On a step
 * whose `maxTurns` is `unbounded`, the request therefore grows with each exchange, in tokens and
 * in the time the decision model takes, and, on TypeSafe's Jev, towards its long-context limit: a
 * step that runs long enough could have an answer miss the 3 s wait, which ends the Run as
 * `runtime_failed`. The maintainer left it uncapped (2026-12-24), since unbounded steps are meant
 * for short clarifications; a cap, such as the step's last N turns, can come later if real calls
 * show long unbounded steps.
 */
function observe(
  work: Work,
  observationId: string,
  questions: ObservationQuestions,
  now: number,
): Work {
  const view = work.state.view;

  if (view === null || work.state.inputClosed) return work;
  const replaced = untimeObservation(stopObservation(work));

  const asked = send(
    withState(replaced, {
      observation: { observationId, questions: Object.keys(questions) },
      observationTimed: observationId,
    }),
    {
      op: "observe",
      observationId,
      request: {
        instructions: view.instructions,
        history: replaced.state.history.slice(replaced.state.stepFrom),
        questions,
      },
    },
  );

  return clock(asked, {
    kind: "set",
    timer: observationTimer(observationId),
    at: now + observationWaitMs,
  });
}

/** The observation awaited, if any, is cancelled: nothing it reports is read from then on. */
function stopObservation(work: Work): Work {
  const awaited = work.state.observation;

  return awaited === null
    ? work
    : send(withState(work, { observation: null }), {
        op: "cancel_observation",
        observationId: awaited.observationId,
      });
}

/** Out of live, or once input closed, no observation is awaited. */
function leaveObservation(work: Work, phase: CarryOutInput["phase"]): Work {
  return phase !== "live" || work.state.inputClosed ? stopObservation(work) : work;
}

/** An observation's wait leaves the clock. */
function untimeObservation(work: Work): Work {
  const timed = work.state.observationTimed;

  return timed === null
    ? work
    : clock(withState(work, { observationTimed: null }), {
        kind: "clear",
        timerId: observationTimer(timed).id,
      });
}

/**
 * An observation's wait stays on the clock only while it is awaited: answered, failed or
 * cancelled, its wait is cleared.
 */
function boundObservation(work: Work): Work {
  const { observation, observationTimed } = work.state;

  return observationTimed !== null && observation?.observationId !== observationTimed
    ? untimeObservation(work)
    : work;
}

function applyDirective(
  work: Work,
  directive: Directive,
  phase: CarryOutInput["phase"],
  now: number,
): Work {
  if (directive.kind === "close_input") {
    const closed = abandonProcedures(
      withState(work, { inputClosed: true, closingOutputId: directive.closingOutputId }),
    );

    // No closing cuts the agent: what is in flight plays to its end.
    return withState(closed, { queued: [{ kind: "closing", farewell: directive.farewell }] });
  }

  // Ending: nothing new starts, what was running stops waiting, and input is closed; the page's
  // audio stops reaching the recognition stream, which stays open to be settled.
  const ending = phase === "ending" || phase === "ended";
  const stopped =
    ending && !work.state.ending
      ? send(abandonProcedures(withState(work, { inputClosed: true, ending: true, queued: [] })), {
          op: "hold",
        })
      : work;

  const { directiveId, operation } = directive;

  const waiting = (next: Work): Work =>
    send(
      withState(next, {
        pending: [...next.state.pending, { directiveId, operation, outputId: directive.outputId }],
      }),
      { op: "ending", directiveId, operation, outputId: directive.outputId },
    );

  switch (operation) {
    case "cancel_reply": {
      const output =
        directive.outputId === null ? null : outputOf(stopped.state, directive.outputId);

      return waiting(
        output === null || !inFlight(output) ? stopped : markCut(stopped, output.outputId, now),
      );
    }

    case "stop_output":
      return waiting(
        stopped.state.outputs
          .filter(playing)
          .reduce((current, output) => markCut(current, output.outputId, now), stopped),
      );
    case "settle_last_answer":
      return waiting(withState(stopped, { endingClosedInput: true }));
    case "discard_later_input":
      return waiting(stopped);
    case "release_session": {
      const settle = stopped.state.pending.find(
        (pending) => pending.operation === "settle_last_answer",
      );

      if (settle === undefined) return waiting(stopped);

      // Held: it is sent once the settlement has an outcome (`releaseWhenSettled`).
      return clock(
        withState(stopped, {
          pending: [...stopped.state.pending, { directiveId, operation, outputId: null }],
          heldRelease: { releaseId: directiveId, settleId: settle.directiveId },
        }),
        { kind: "set", timer: lastAnswerTimer(settle.directiveId), at: now + lastAnswerWaitMs },
      );
    }
  }
}

/**
 * A release held for the last answer goes to the driver once settling it has an outcome, the
 * wait's expiry included, or once the Run has ended; the wait is over either way.
 */
function releaseWhenSettled(work: Work, phase: CarryOutInput["phase"]): Work {
  const held = work.state.heldRelease;

  if (held === null) return work;
  const ended = phase === "ended" || phase === "delivered";
  const settling = work.state.pending.some((pending) => pending.directiveId === held.settleId);

  if (settling && !ended) return work;

  return clock(
    send(withState(work, { heldRelease: null }), {
      op: "ending",
      directiveId: held.releaseId,
      operation: "release_session",
      outputId: null,
    }),
    { kind: "clear", timerId: lastAnswerTimer(held.settleId).id },
  );
}

// Procedures: one at a time.

function runProcedures(work: Work, phase: CarryOutInput["phase"], now: number): Work {
  let current = work;

  for (let guard = 0; guard < 16; guard += 1) {
    const running = current.state.running;

    if (running === null) {
      if (phase !== "live" && phase !== "closing") return current;
      const [next, ...rest] = current.state.queued;

      if (next === undefined) return current;
      current = startIntent(withState(current, { queued: rest }), next);
      continue;
    }

    if (running.stage === "idle_wait") {
      if (current.state.outputs.some(inFlight)) return current;
      current = ask(current, running);
      continue;
    }

    const asked = current.state.outputs.find(
      (output) => output.requestedBy === running.procedureId,
    );

    // The closing with no farewell, or an output that started or was cut, is done.
    if (asked === undefined || asked.stage !== "requested") {
      current = withState(clearWait(current, running), { running: null });
      continue;
    }

    if (running.armed) return current;

    return clock(withState(current, { running: { ...running, armed: true } }), {
      kind: "set",
      timer: waitTimer(running.procedureId),
      at: now + outputStartMs,
    });
  }

  throw new Error("a procedure did not reach a wait");
}

function startIntent(work: Work, intent: Intent): Work {
  if (intent.kind === "closing")
    return withState(work, {
      running: { procedureId: "closing", intent, stage: "idle_wait", armed: false },
    });
  const procedures = work.state.procedures + 1;

  return withState(work, {
    procedures,
    running: {
      procedureId: `reply-${String(procedures)}`,
      intent,
      stage: "idle_wait",
      armed: false,
    },
  });
}

/** The procedure asks for its output: the model's reply, or the farewell word for word. */
function ask(work: Work, procedure: Procedure): Work {
  const next = withState(work, { running: { ...procedure, stage: "started_wait" } });

  if (procedure.intent.kind === "closing") return askFarewell(next, procedure.intent.farewell);
  const view = next.state.view;

  if (view === null) return next;
  const tools = next.state.inputClosed || !participantSpoke(next.state) ? [] : view.tools;
  const outputId = procedure.procedureId;

  return send(
    requested(next, {
      outputId,
      step: view.stepLabel,
      kind: "reply",
      offered: tools.map(({ name }) => name),
      text: null,
      requestedBy: procedure.procedureId,
    }),
    {
      op: "respond",
      outputId,
      request: {
        instructions: view.instructions,
        history: next.state.history,
        tools: tools.map(({ name, description }) => ({ name, description })),
      },
    },
  );
}

/**
 * Whether the conversation the model reads holds words of the participant's: until it does, a reply
 * is the opening, or takes its place, and is offered no tools.
 */
function participantSpoke(state: CascadeState): boolean {
  return state.history.some((turn) => turn.role === "participant");
}

function askFarewell(work: Work, farewell: Farewell): Work {
  if (farewell.kind === "none") return work;
  const outputId = work.state.closingOutputId ?? "closing";

  return send(
    requested(work, {
      outputId,
      step: closingStep,
      kind: "farewell",
      offered: [],
      text: farewell.text,
      requestedBy: "closing",
    }),
    { op: "say", outputId, text: farewell.text },
  );
}

/** An output Carry out asks for is requested from then on, until it starts. */
function requested(
  work: Work,
  asked: Pick<CascadeOutput, "outputId" | "step" | "kind" | "offered" | "text" | "requestedBy">,
): Work {
  const output: CascadeOutput = {
    ...asked,
    stage: "requested",
    startsAt: null,
    words: [],
    spoken: false,
    playbackEndsAt: null,
    timed: false,
  };

  return withState(work, { outputs: [...work.state.outputs, output] });
}

function abandonProcedures(work: Work): Work {
  const running = work.state.running;
  const cleared = running === null ? work : clearWait(work, running);

  return withState(cleared, { running: null, queued: [] });
}

function clearWait(work: Work, procedure: Procedure): Work {
  return procedure.armed
    ? clock(work, { kind: "clear", timerId: waitTimer(procedure.procedureId).id })
    : work;
}

/**
 * Every output whose speech completed, not yet timed and not cut: the page hears its end, and one
 * with audio still to play gets its `PlaybackEnd` timer at the playhead's end.
 */
function timePlayback(work: Work): Work {
  let current = work;

  for (const output of work.state.outputs) {
    if (!output.spoken || output.timed || output.stage === "cut") continue;
    const timed = withState(current, {
      outputs: withOutput(current.state, output.outputId, (entry) => ({ ...entry, timed: true }))
        .outputs,
    });
    const ended = send(timed, { op: "end_output", outputId: output.outputId });

    current =
      output.playbackEndsAt !== null && inFlight(output)
        ? clock(ended, {
            kind: "set",
            timer: playbackTimer(output.outputId),
            at: output.playbackEndsAt,
          })
        : ended;
  }

  return current;
}

/**
 * The input gate, last in each pass. Live, allowed, the recognition stream always hears the
 * participant. Live, not allowed, it hears only while nothing is in flight or on its way and the
 * gate's cushion after the agent's last output passed: when an output is in flight the stream
 * closes; once nothing is, the `GateOpen` timer is set a cushion from now, and its expiry opens
 * the gate with a fresh stream. Outside live, in closing, the stream closes; Ending holds it.
 */
function setGate(work: Work, phase: CarryOutInput["phase"], now: number): Work {
  const state = work.state;

  if (state.ending) return work;

  if (phase !== "live" || !state.wentLive || state.inputClosed)
    return state.listening ? deafen(work) : work;

  if (state.settings.interruption === "allowed") return state.listening ? work : listen(work);
  const inFlightOutput = state.outputs.findLast(inFlight);

  if (inFlightOutput !== undefined || state.running !== null || state.queued.length > 0) {
    const closed = state.listening ? deafen(work) : work;
    const untimed =
      state.gateTimed && state.gateOutputId !== null
        ? clock(closed, { kind: "clear", timerId: gateTimer(state.gateOutputId).id })
        : closed;

    return withState(untimed, {
      gateOpen: false,
      gateTimed: false,
      gateOutputId: inFlightOutput?.outputId ?? state.gateOutputId,
    });
  }

  if (state.gateOpen) return state.listening ? work : listen(work);

  if (state.gateTimed) return work;
  const outputId = state.gateOutputId ?? "none";

  return clock(withState(work, { gateTimed: true, gateOutputId: outputId }), {
    kind: "set",
    timer: gateTimer(outputId),
    at: now + gateCushionMs,
  });
}

/**
 * A fresh recognition stream hears the participant, with no turn open. A turn that a closed stream
 * left open never ends: kept, it would take the next answer as its own, ignored if it was. Until a
 * fresh stream opens it stays, so that Ending names the answer whose words never came.
 */
function listen(work: Work): Work {
  return send(withState(work, { listening: true, heard: null }), { op: "listen" });
}

function deafen(work: Work): Work {
  return send(withState(work, { listening: false }), { op: "deafen" });
}

// Cuts.

/**
 * The output is cut wherever it got at `now`: its reply and speech stop, the page clears it, and
 * its timer, if set, no longer fires. Filed, the Record marks it with the words heard by then,
 * which the conversation keeps too; not filed, it was never heard, and neither keeps anything.
 * Either way, how much of it was delivered goes to the Design.
 */
function markCut(work: Work, outputId: string, now: number, filed = true): Work {
  const output = outputOf(work.state, outputId);

  if (output === null || output.stage === "cut") return work;
  const cancelled = send(work, { op: "cancel_output", outputId });

  const cleared =
    output.timed && output.playbackEndsAt !== null
      ? clock(cancelled, { kind: "clear", timerId: playbackTimer(outputId).id })
      : cancelled;

  const text = filed ? heardText(output, now) : "";
  const state = withOutput(cleared.state, outputId, (current) => ({ ...current, stage: "cut" }));

  return {
    ...cleared,
    state: { ...state, history: withTurn(state.history, { role: "agent", text }) },
    cut: filed ? [...cleared.cut, { outputId, step: output.step, text }] : cleared.cut,
    delivered: [...cleared.delivered, deliveryOf(output, now)],
  };
}

/**
 * How much of an output cut at `now` was delivered: its audio had started once the playhead
 * reached its start; it played until the cut, or its audio's end if that came first; the words
 * heard by then; and whether its speech gave word timings.
 */
function deliveryOf(output: CascadeOutput, now: number): CutDelivery {
  const { outputId, step, startsAt } = output;
  const hasWordTimings = output.words.length > 0;

  if (startsAt === null || startsAt > now)
    return { outputId, step, started: false, heardMs: 0, heardText: "", hasWordTimings };
  const playedUntil = Math.min(now, output.playbackEndsAt ?? now);

  return {
    outputId,
    step,
    started: true,
    heardMs: Math.max(0, playedUntil - startsAt),
    heardText: heardText(output, now),
    hasWordTimings,
  };
}

function withState(work: Work, change: Partial<CascadeState>): Work {
  return { ...work, state: { ...work.state, ...change } };
}

function send(work: Work, command: CascadeCommand): Work {
  return { ...work, commands: [...work.commands, command] };
}

function clock(work: Work, request: ClockRequest): Work {
  return { ...work, clock: [...work.clock, request] };
}
