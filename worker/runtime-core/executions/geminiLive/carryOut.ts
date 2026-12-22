/**
 * Gemini Live's Carry out (S4): the only place driver commands come from. In each pass it
 * reacts to the pass's event, adopts the Design's view, applies the moves, then the directives,
 * and runs the one procedure in progress as far as it can.
 *
 * - The first view sets Gemini's session up with its instructions, as they are, and no tools.
 *   Gemini's session keeps that view.
 * - The view's tools are given once the opening is over (`openingOver`, `state.ts`), while the Run
 *   is live and its input open: offered from the setup, Gemini 4 Live sometimes called `finish`
 *   during its opening, whatever the opening's request said (#114). The closing removes them; a
 *   Run that closes or ends before then never gives them.
 * - Going live opens the participant's audio to Gemini; until then the driver drops it.
 * - Gemini starts the automatic reply at the turn's end, from the session it has.
 * - A reply the Performer did not ask for may play only while live, with no procedure running
 *   other than one waiting for that reply; any other is never opened at the page and is never
 *   heard. So is Gemini's reply to an ignored commit, and a reply asked for by a procedure the
 *   closing or Ending abandoned.
 * - The Run's interruption setting decides. Allowed, Gemini's session interrupts its reply
 *   when it hears speech (`START_OF_ACTIVITY_INTERRUPTS`), and speech over the agent has Carry out
 *   cut the output playing at once: the page clears it, and the Record marks it cut with the words
 *   heard by then. Not allowed, Gemini's session does not interrupt (`NO_INTERRUPTION`), Carry out
 *   cuts nothing, and Translate marks a commit spoken over the agent ignored.
 * - Every tool call is answered at once with a fixed answer.
 * - One procedure at a time, as data: a `speak` lets what is in flight be heard, then asks
 *   Gemini with a user turn and waits until Gemini starts its reply, bounded by a `Wait`.
 * - An output's audio is all sent once its turn ends: the page lets it play, and its
 *   `PlaybackEnd` timer, at the playhead's end, is the output played.
 * - The closing stops the participant's audio, removes the tools, lets what is in flight
 *   play to its end, then asks Gemini to say the farewell word for word, filed under
 *   `closing`. With no farewell there is nothing to say. No closing cuts the agent.
 * - Ending: input closes, nothing new starts, and each operation goes to the driver, which
 *   carries it out at once: the reply cancelled and the page's playback cleared, the
 *   participant's audio stopped, and the release closing Gemini's session and the page's
 *   attachment, its last control message saying how the media ends.
 *
 * Piece: executions/geminiLive
 * Implements: S4
 */
import type { Directive, Farewell } from "../contract/directives.ts";
import type { DriverEvent, ResultWarning } from "../contract/events.ts";
import type { SpeechMove } from "../contract/moves.ts";
import type { CarryOutInput, ClockRequest, CutOutput } from "../contract/performer.ts";
import type { View } from "../contract/view.ts";
import type { GeminiLiveCommand } from "./messages.ts";
import {
  heardText,
  inFlight,
  outputOf,
  playbackTimer,
  playing,
  waitTimer,
  withOutput,
  type GeminiLiveState,
  type GeminiOutput,
  type Intent,
  type Procedure,
} from "./state.ts";

export type Work = Readonly<{
  state: GeminiLiveState;
  commands: readonly GeminiLiveCommand[];
  clock: readonly ClockRequest[];
  cut: readonly CutOutput[];
  warnings: readonly ResultWarning[];
}>;

/** How long Gemini may take to start the reply a procedure asked for. */
const replyStartMs = 10_000;

/**
 * What asks Gemini for a reply of its own, from its instructions: the opening's words. Gemini has
 * no request for a reply without a turn of input, so this is a user turn of text, and it must not
 * read as the participant's: Gemini 4 Live took "Begin now, following your instructions." for the
 * participant's answer and called `finish` before it said its opening (#98). It says, as a note on
 * the call, that the participant has said nothing yet and that the agent speaks first. The wording
 * alone does not hold every time: what keeps `finish` out of the opening is that Gemini does not
 * have it yet (`toolsOn`, #114).
 */
const replyPrompt =
  "[Call note, not the participant's words: the participant has just joined the call and has not said anything yet. Start the conversation now, exactly as your instructions say to begin.]";

/** The step label the closing's outputs are filed under: closing is a Lifecycle phase. */
const closingStep = "closing";

/**
 * How Gemini is asked to say the farewell word for word: the instruction the Gemini 4 Live probe
 * found it follows (#86), around the sentence.
 */
function farewellPrompt(sentence: string): string {
  return `Say exactly this sentence and nothing else: "${sentence}"`;
}

export function carryOut(state: GeminiLiveState, input: CarryOutInput): Work {
  const start: Work = { state, commands: [], clock: [], cut: [], warnings: [] };

  const created =
    input.event === null && !state.setUp && input.view !== null ? setUp(start, input.view) : start;

  const live = goLive(created, input.phase);
  const reacted = reactToEvent(live, input);
  const adopted = adoptView(reacted, input.view, input.phase);
  const moved = input.moves.reduce((work, move) => applyMove(work, move, input.now), adopted);

  const directed = input.directives.reduce(
    (work, directive) => applyDirective(work, directive, input.phase, input.now),
    moved,
  );

  return timePlayback(runProcedures(toolsOn(directed, input.phase), input.phase, input.now));
}

/** Gemini's session is set up with the first view's instructions, and no tools yet. */
function setUp(work: Work, view: View): Work {
  return send(
    { ...work, state: { ...work.state, view, setUp: true } },
    {
      op: "setup",
      setup: { instructions: view.instructions },
    },
  );
}

/** Once live, the participant's audio goes to Gemini. */
function goLive(work: Work, phase: CarryOutInput["phase"]): Work {
  if (phase !== "live" || work.state.wentLive) return work;

  return send(
    { ...work, state: { ...work.state, wentLive: true, listening: true } },
    { op: "listen", on: true },
  );
}

function reactToEvent(work: Work, input: CarryOutInput): Work {
  const event: DriverEvent | null = input.event;

  if (event === null) return work;
  const live = input.phase === "live" && !work.state.inputClosed;

  switch (event.kind) {
    case "participant_started_speaking":
      // Allowed, speech over the agent cuts the output playing at once.
      return live && work.state.settings.interruption === "allowed"
        ? work.state.outputs
            .filter((output) => inFlight(output) && output.opened)
            .reduce((current, output) => cutOutput(current, output.outputId, input.now), work)
        : work;
    case "participant_turn_ended": {
      // A commit spoken over the agent is no turn: Gemini's reply to it is never heard.
      if (event.ignored) return withState(work, { ignoringReply: true });

      return withState(work, {
        ignoringReply: false,
        expectingAutomatic: live && work.state.running === null,
      });
    }

    case "output_started":
      return admitReply(work, event.outputId, live);
    case "tool_call":
      return input.phase === "live" || input.phase === "closing"
        ? send(work, { op: "tool_answer", callId: event.callId, name: event.name })
        : work;
    case "output_cut": {
      // Gemini cut the turn itself: the page clears what is left of it.
      const output = outputOf(work.state, event.outputId);

      return output?.opened === true ? clearPlayback(work, output) : work;
    }

    case "acknowledgement":
    case "input_gate_opened":
    case "output_audio_complete":
    case "connection_lost":
    case "ending_operation_outcome":
    case "execution_connected":
    case "output_ended":
    case "output_played":
    case "output_text_final":
    case "output_words_produced":
    case "participant_text_final":
    case "participant_words_heard":
    // Gemini Live observes nothing: no observation is ever asked of it.
    case "observation_result":
    case "provider_failure":
    case "usage_reported":
      return work;
  }
}

/**
 * The reply a running procedure asked for plays; a reply Gemini started on its own plays
 * only while live, for a turn that just ended or with no procedure running, and never in answer to
 * an ignored commit. Any other is never heard.
 */
function admitReply(work: Work, outputId: string, live: boolean): Work {
  const output = outputOf(work.state, outputId);

  if (output === null || output.turn === null) return work;
  const running = work.state.running;

  if (output.stage === "cut") return work;

  if (output.requestedBy !== null)
    return output.requestedBy === running?.procedureId
      ? open(work, output, output.turn)
      : mute(work, output);

  if (!work.state.expectingAutomatic && work.state.ignoringReply)
    return mute(withState(work, { ignoringReply: false }), output);

  const expected = live && (work.state.expectingAutomatic || running === null);

  return expected
    ? open(withState(work, { expectingAutomatic: false }), output, output.turn)
    : mute(work, output);
}

function open(work: Work, output: GeminiOutput, turn: number): Work {
  return send(
    {
      ...work,
      state: withOutput(work.state, output.outputId, (current) => ({ ...current, opened: true })),
    },
    { op: "open_output", outputId: output.outputId, turn },
  );
}

/** A reply that may not be heard: never opened at the page, and cut, unrecorded. */
function mute(work: Work, output: GeminiOutput): Work {
  return markCut(work, output.outputId, null);
}

function adoptView(work: Work, view: View | null, phase: CarryOutInput["phase"]): Work {
  if (view === null || (phase !== "starting" && phase !== "live")) return work;

  return withState(work, { view });
}

function applyMove(work: Work, move: SpeechMove, now: number): Work {
  switch (move.kind) {
    case "cut":
      return cutOutput(work, move.outputId, now);
    case "speak":
      return withState(work, { queued: [...work.state.queued, { kind: "reply" }] });
    // Gemini Live does not observe, so the Run starts no design that does on it (`run/start.ts`).
    case "observe":
      return work;
  }
}

function applyDirective(
  work: Work,
  directive: Directive,
  phase: CarryOutInput["phase"],
  now: number,
): Work {
  if (directive.kind === "close_input") {
    const closed = stopListening(
      abandonProcedures(
        withState(work, {
          inputClosed: true,
          expectingAutomatic: false,
          closingOutputId: directive.closingOutputId,
        }),
      ),
    );

    // No closing cuts the agent: what is in flight plays to its end.
    return withState(toolsOff(closed), {
      queued: [{ kind: "closing", farewell: directive.farewell }],
    });
  }

  // Ending: nothing new starts, what was running stops waiting, and input is closed.
  const ending = phase === "ending" || phase === "ended";

  const stopped = ending
    ? stopListening(
        abandonProcedures(withState(work, { inputClosed: true, ending: true, queued: [] })),
      )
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

      return waiting(output === null ? stopped : markCut(stopped, output.outputId, now));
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
    case "release_session":
      return waiting(stopped);
  }
}

function stopListening(work: Work): Work {
  return work.state.listening
    ? send(withState(work, { listening: false }), { op: "listen", on: false })
    : work;
}

/**
 * Gemini's session gets the view's tools, once, when the opening is over. Run after the pass's
 * directives, so a pass that closes input gives none, and before its procedures, so that a reply
 * asked for next has them.
 */
function toolsOn(work: Work, phase: CarryOutInput["phase"]): Work {
  const { view, offered, openingOver, inputClosed } = work.state;

  if (phase !== "live" || inputClosed || !openingOver || offered.length > 0) return work;
  const tools = view?.tools.map(({ name, description }) => ({ name, description })) ?? [];

  return tools.length === 0
    ? work
    : send(withState(work, { offered: tools.map(({ name }) => name) }), { op: "tools_on", tools });
}

function toolsOff(work: Work): Work {
  return work.state.offered.length === 0
    ? work
    : send(withState(work, { offered: [] }), { op: "tools_off" });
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
      if (!idle(current.state)) return current;
      current = ask(current, running);
      continue;
    }

    const asked = current.state.outputs.find(
      (output) => output.requestedBy === running.procedureId,
    );

    // The closing with no farewell, or a reply whose output Gemini started, is done.
    if (asked === undefined || asked.turn !== null || !inFlight(asked)) {
      current = withState(clearWait(current, running), { running: null });
      continue;
    }

    if (running.armed) return current;

    return clock(withState(current, { running: { ...running, armed: true } }), {
      kind: "set",
      timer: waitTimer(running.procedureId),
      at: now + replyStartMs,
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

/** Nothing is left to hear, and no automatic reply is on its way. */
function idle(state: GeminiLiveState): boolean {
  return !state.expectingAutomatic && !state.outputs.some(inFlight);
}

/** The procedure asks Gemini: a reply from its instructions, or the farewell word for word. */
function ask(work: Work, procedure: Procedure): Work {
  const next = withState(work, { running: { ...procedure, stage: "started_wait" } });

  if (procedure.intent.kind === "closing") return askFarewell(next, procedure.intent.farewell);
  const view = next.state.view;

  if (view === null) return next;

  return send(requested(next, procedure.procedureId, procedure.procedureId, view.stepLabel), {
    op: "prompt",
    text: replyPrompt,
    purpose: "reply",
  });
}

function askFarewell(work: Work, farewell: Farewell): Work {
  if (farewell.kind === "none") return work;

  return send(requested(work, work.state.closingOutputId ?? "closing", "closing", closingStep), {
    op: "prompt",
    text: farewellPrompt(farewell.text),
    purpose: "farewell",
  });
}

/** A reply Carry out asks for is an output from then on, requested, until Gemini starts it. */
function requested(work: Work, outputId: string, procedureId: string, step: string): Work {
  const output: GeminiOutput = {
    outputId,
    turn: null,
    step,
    offered: [],
    stage: "requested",
    generating: false,
    opened: false,
    startsAt: null,
    audioMs: 0,
    playbackEndsAt: null,
    timed: false,
    deltas: [],
    requestedBy: procedureId,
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
 * Every opened output whose turn ended with audio, not yet timed: its audio is all sent, and its
 * `PlaybackEnd` timer is set at the playhead's end.
 */
function timePlayback(work: Work): Work {
  let current = work;

  for (const output of work.state.outputs) {
    if (!output.opened || output.timed || output.playbackEndsAt === null || !inFlight(output))
      continue;
    const timed = withState(current, {
      outputs: withOutput(current.state, output.outputId, (entry) => ({ ...entry, timed: true }))
        .outputs,
    });

    current = clock(send(timed, { op: "end_output", outputId: output.outputId }), {
      kind: "set",
      timer: playbackTimer(output.outputId),
      at: output.playbackEndsAt,
    });
  }

  return current;
}

// Cuts.

/** Stops an output wherever it got, and marks it cut for the Record with the words heard. */
function cutOutput(work: Work, outputId: string, now: number): Work {
  const output = outputOf(work.state, outputId);

  if (output === null || !inFlight(output)) return work;

  return markCut(work, outputId, now);
}

/** The page clears an opened output at once; its timer, if set, no longer fires. */
function clearPlayback(work: Work, output: GeminiOutput): Work {
  const cleared = send(work, { op: "cancel_output", outputId: output.outputId });

  return output.timed
    ? clock(cleared, { kind: "clear", timerId: playbackTimer(output.outputId).id })
    : cleared;
}

/**
 * The output is cut: its stage, the page's playback, and, cut at `now`, the Record's mark with the
 * words heard by then; with no time, it was never to be heard and the Record keeps nothing.
 */
function markCut(work: Work, outputId: string, now: number | null): Work {
  const output = outputOf(work.state, outputId);

  if (output === null || output.stage === "cut") return work;
  const cleared = output.opened ? clearPlayback(work, output) : work;

  const state = withOutput(cleared.state, outputId, (current) => ({
    ...current,
    stage: "cut",
    generating: false,
  }));

  return {
    ...cleared,
    state,
    cut:
      now !== null
        ? [...cleared.cut, { outputId, step: output.step, text: heardText(output, now) }]
        : cleared.cut,
  };
}

function withState(work: Work, change: Partial<GeminiLiveState>): Work {
  return { ...work, state: { ...work.state, ...change } };
}

function send(work: Work, command: GeminiLiveCommand): Work {
  return { ...work, commands: [...work.commands, command] };
}

function clock(work: Work, request: ClockRequest): Work {
  return { ...work, clock: [...work.clock, request] };
}
