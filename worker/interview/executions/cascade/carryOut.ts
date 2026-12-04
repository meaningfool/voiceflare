/**
 * Cascade's Carry out (S4): the only place driver commands come from (R9). In each pass it
 * reacts to the pass's event, adopts the Design's view, applies the moves, then the directives,
 * and runs the one procedure in progress as far as its waits allow (X5).
 *
 * - X1, D8: an automatic reply starts in the turn-end pass, from the view as it stood before
 *   that pass; the Design's new view applies from the next request. A `speak` proposed in that
 *   pass acts on the reply already started.
 * - X2: a reply starts only when Carry out asks for one: automatically only while live, in an
 *   automatic step, with no procedure running: a turn that ends while one runs starts none, as
 *   Realtime cancels the reply OpenAI starts then. Text that arrives for a cut output is never
 *   synthesized.
 * - D9: the Run's interruption setting. When it does not allow interruption, package 7's
 *   non-interruptible microphone: the conversation alternates. Once an output's end was
 *   delivered while live, with input open and nothing more to say, Carry out opens one listening
 *   opportunity after it, which the browser takes once that output has played, as package 7's
 *   turn taking does (`worker/providers/cascade/turnTaking.ts`). No listening opens between an
 *   output and the next one Carry out already has to say. Speech still heard over the
 *   interviewer cuts nothing; Translate marks its commit ignored, and it starts no reply; its
 *   turn's end closed the opportunity, so listening opens again unless an output still to come
 *   opens it at its end. When it
 *   allows interruption, one listening opportunity is kept open while live with input open, which
 *   the browser takes at once, so the participant is heard while the interviewer speaks; each
 *   turn's end opens the next.
 * - X3: when the Run allows interruption and the participant starts speaking over the
 *   interviewer while live, the output in flight is cut: its model response and synthesis are
 *   cancelled and the browser clears it, or a delivered output still playing is stopped. In
 *   closing, input is closed and nothing is cut.
 * - X4: Cascade's requests are stateless and carry text turns only, as package 7's do, so a
 *   tool call leaves nothing at the provider to answer before the next request: the call is
 *   recorded, and only an offered call from an output not cut reaches the Design.
 * - X5, D13: one procedure at a time, written as data. A `speak` that cuts pre-empts at once;
 *   one that lets the output finish waits for the running procedure's end. Every request is
 *   built when its procedure starts, from the view current then.
 * - D17, D29: the move wins, so the speech beside it is cut: its synthesis is cancelled and the
 *   browser clears it, and nothing more of it is heard. Its model response is not cancelled: it
 *   runs on to its end, as package 7's reply had completed before its move, so the response's
 *   usage is reported. Every other cut cancels the model response too: Ending's cancel at Stop,
 *   X3, as package 7 cancels the response it cuts then.
 * - X6, D5: the closing settles the last answer, lets the reply in flight play to its end, then
 *   speaks the farewell through speech output, with no model request, filed under the step label
 *   `closing` (D28). No closing cuts the interviewer.
 * - X8: each wait sets a `Wait` timer on the clock; the browser's end of playback is a
 *   `PlaybackEnd` timer (D26).
 * - D25: the view's reply mode, its tools and a verbatim sentence are read through their
 *   capabilities' modules; each output keeps the tools of the view it started from (X4).
 * - X9: Stop's cut follows in the pass: Ending cancels the reply being produced and stops what
 *   the browser still plays.
 * - R10: none of this is a design's: every design gets the same interruption, tool answering,
 *   closing and Ending.
 * - Ending: input closes, nothing new starts, and each operation becomes its commands and waits
 *   for its answer. The discard and the release are held while settling the last answer has no
 *   outcome, as package 7 discards later input and releases the session once its final input
 *   settled: discarding would drop the opportunity being settled, and the release would end the
 *   speech input settling it. They go out once the settlement has an outcome, or once the Run
 *   has ended (R9: the sequencing is Carry out's, and the drivers carry each command as it comes,
 *   as Realtime's release is held). Settling the last answer is bounded as package 7's Runtime
 *   bounds its final input (X8, D22): while no words of an answer were heard, a `Wait` gives the
 *   settlement package 7's quiet second, at whose end nothing was left to settle; while words
 *   were heard and not settled, a `Wait` ends at package 7's drain checkpoint, 9 s after Ending
 *   started, failing the settlement, timed out, so the discard and the release go out with the
 *   answer still pending. A fresh Performer after a restart sends them all the same: with no
 *   session to carry them, the session driver reports them unavailable (D22).
 *
 * Piece: executions/cascade
 * Implements: S4, R9, X1, X2, X3, X4, X5, X6, D5, D8, D9, D13, D17, D29, R10, X9, E0, D25, D26, D28
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */
import { repliesAutomatically } from "../../capabilities/automaticReply.ts";
import { toolsOf } from "../../capabilities/toolCalls.ts";
import { sentenceOf } from "../../capabilities/verbatimSentence.ts";
import type { Directive } from "../contract/directives.ts";
import type { DriverEvent } from "../contract/events.ts";
import type { SpeechMove } from "../contract/moves.ts";
import type { CarryOutInput, ClockRequest, CutOutput } from "../contract/performer.ts";
import type { View } from "../contract/view.ts";
import { closingProcedure, closingProcedureId, closingStep } from "./closing.ts";
import type { CascadeCommand, ModelRequest } from "./messages.ts";
import { replyProcedure, sentenceProcedure } from "./procedures.ts";
import {
  currentStep,
  isAudible,
  outputOf,
  playbackEndTimer,
  requestHistory,
  waitTimer,
  withOutput,
  type CascadeOutput,
  type CascadeState,
  lastAnswerTimer,
  type HeldOperation,
  type Intent,
  type Procedure,
  type Wait,
  unheard,
} from "./state.ts";

/**
 * How long Ending's settlement of the last answer waits for words when none were heard: package
 * 7's quiet second after input closed (`closeConversationInput` in
 * `worker/runtime/interviewFinalizationComposition.ts`), after which it settles a final input it
 * holds no answer for.
 */
export const lastAnswerQuietMs = 1_000;

/**
 * How long after Ending starts its settlement of the last answer waits for words heard and not
 * settled: package 7's drain checkpoint (`drainCheckpointPeriodMs` in
 * `worker/runtime/interviewFinalizationModel.ts`), which releases the session with that answer
 * still pending, leaving the last second of Ending's cutoff (D19) for the release's answer.
 */
export const lastAnswerWaitMs = 9_000;

export type Work = Readonly<{
  state: CascadeState;
  commands: readonly CascadeCommand[];
  clock: readonly ClockRequest[];
  cut: readonly CutOutput[];
}>;

export function carryOut(state: CascadeState, input: CarryOutInput): Work {
  const start: Work = { state, commands: [], clock: [], cut: [] };

  const created =
    input.event === null && state.view === null && input.view !== null
      ? send({ ...start, state: { ...state, view: input.view } }, { driver: "session", op: "open" })
      : start;

  const reacted = reactToEvent(created, input);
  const adopted = adoptView(reacted, input.view, input.phase);
  const moved = input.moves.reduce(applyMove, adopted);

  const directed = input.directives.reduce(
    (work, directive) => applyDirective(work, directive, input),
    moved,
  );

  return sendHeld(
    keepListening(listenAfter(runProcedures(directed, input.phase, input.now), input), input),
    input.phase,
  );
}

/**
 * D9, interruption allowed: while live with input open, one listening opportunity is open, which
 * the browser takes at once, without waiting for any output to play.
 */
function keepListening(work: Work, input: CarryOutInput): Work {
  if (
    work.state.interruption !== "allowed" ||
    input.phase !== "live" ||
    work.state.inputClosed ||
    work.state.listening
  )
    return work;

  return listen(work, null);
}

function listen(work: Work, afterOutputId: string | null): Work {
  const opportunities = work.state.opportunities + 1;

  return send(
    { ...work, state: { ...work.state, opportunities, listening: true } },
    {
      driver: "speech_input",
      op: "listen",
      opportunityId: `listening-${String(opportunities)}`,
      afterOutputId,
    },
  );
}

/**
 * D9, interruption not allowed: once an output's end was delivered while live, with input open
 * and nothing more to say, one listening opportunity opens after it; the browser takes it once
 * that output has played.
 */
function listenAfter(work: Work, input: CarryOutInput): Work {
  const event = input.event;

  if (
    work.state.interruption !== "not_allowed" ||
    event?.kind !== "output_ended" ||
    input.phase !== "live" ||
    work.state.inputClosed ||
    work.state.running !== null ||
    work.state.queued.length > 0 ||
    outputOf(work.state, event.outputId)?.stage === "cut"
  )
    return work;

  return listen(work, event.outputId);
}

/**
 * D9, interruption not allowed: an ignored turn's end closed the listening opportunity it was
 * heard in, and starts no reply. Unless an output still to be produced or said opens the next
 * one at its end, listening opens again: after the last output whose end was delivered, which
 * the browser may still be playing, or at once when every output has played or was cut.
 */
function listenAgain(work: Work, input: CarryOutInput): Work {
  const state = work.state;

  if (
    input.phase !== "live" ||
    state.inputClosed ||
    state.running !== null ||
    state.queued.length > 0 ||
    state.outputs.some((output) => output.stage === "requested" || output.stage === "started")
  )
    return work;
  const playing = state.outputs.findLast((output) => output.stage === "ended");

  return listen(work, playing?.outputId ?? null);
}

function reactToEvent(work: Work, input: CarryOutInput): Work {
  const event: DriverEvent | null = input.event;

  if (event === null) return work;

  switch (event.kind) {
    case "participant_started_speaking":
      // Speech over the interviewer cuts it only when the Run allows interruption (X3, D9).
      return input.phase === "live" &&
        !work.state.inputClosed &&
        work.state.interruption === "allowed"
        ? cutInFlight(work)
        : work;
    case "participant_turn_ended": {
      const view = work.state.view;

      if (event.ignored) return listenAgain(work, input);

      if (
        input.phase !== "live" ||
        work.state.inputClosed ||
        view === null ||
        !repliesAutomatically(view) ||
        work.state.running !== null
      )
        return work;

      // The reply starts from the view the model had before this pass (X1), at once, so a
      // speak proposed in this pass acts on it.
      return runProcedures(startReply(work, view), input.phase, input.now);
    }

    case "execution_connected":
      return work.state.releaseOnConnect
        ? send(
            { ...work, state: { ...work.state, releaseOnConnect: false } },
            { driver: "session", op: "release", sessionId: work.state.sessionId },
          )
        : work;
    case "acknowledgement":
      return forwardText(work, event.procedureId);
    case "output_ended": {
      const output = outputOf(work.state, event.outputId);

      if (output === null || output.playbackEndsAt === null) return work;

      return clock(work, {
        kind: "set",
        timer: playbackEndTimer(output.outputId),
        at: output.playbackEndsAt,
      });
    }

    case "connection_lost":
    case "ending_operation_outcome":
    case "output_played":
    case "output_started":
    case "output_text_final":
    case "output_words_produced":
    case "participant_text_final":
    case "participant_words_heard":
    case "provider_failure":
    case "tool_call":
    case "usage_reported":
      return work;
  }
}

function adoptView(work: Work, view: View | null, phase: CarryOutInput["phase"]): Work {
  if (view === null || (phase !== "starting" && phase !== "live")) return work;

  return { ...work, state: { ...work.state, view } };
}

function applyMove(work: Work, move: SpeechMove): Work {
  if (move.kind === "cut") return cutOutput(work, move.outputId);

  // The move wins (D17): its speech is cut, but a model response it cuts runs on to its end so
  // that its usage is reported (D29).
  if (move.inFlight === "cut")
    return queue(
      cutInFlight(queue(work, []), () => "runs_on"),
      [{ kind: "speak", source: move.source }],
    );

  return queue(work, [...work.state.queued, { kind: "speak", source: move.source }]);
}

function applyDirective(work: Work, directive: Directive, input: CarryOutInput): Work {
  const phase = input.phase;

  if (directive.kind === "close_input") {
    const closed = send(
      queue(
        {
          ...work,
          state: {
            ...work.state,
            inputClosed: true,
            settles: [...work.state.settles, closingProcedureId],
          },
        },
        [],
      ),
      { driver: "speech_input", op: "finalize" },
    );

    // No closing cuts the interviewer: the reply in flight plays to its end, then the closing (D5).
    return queue(closed, [
      { kind: "closing", farewell: directive.farewell, closingOutputId: directive.closingOutputId },
    ]);
  }

  // Ending: nothing new starts, what was running stops waiting, and input is closed: only
  // text a finalization settles still counts (Translate).
  const ending = phase === "ending" || phase === "ended";

  const stopped = ending
    ? abandonProcedures({ ...work, state: { ...work.state, inputClosed: true, ending: true } })
    : work;

  const pending = { directiveId: directive.directiveId, operation: directive.operation };

  const waiting = (outputId: string | null, next: Work): Work => ({
    ...next,
    state: { ...next.state, pending: [...next.state.pending, { ...pending, outputId }] },
  });

  switch (directive.operation) {
    case "cancel_reply":
      return directive.outputId === null
        ? stopped
        : waiting(directive.outputId, cutOutput(stopped, directive.outputId));
    case "stop_output": {
      const playing = stopped.state.outputs.filter(isAudible);

      const marked = playing.reduce(
        (current, output) => markCut(current, output.outputId),
        stopped,
      );

      return waiting(null, send(marked, { driver: "output", op: "stop", outputId: null }));
    }

    case "settle_last_answer":
      return waiting(
        null,
        boundLastAnswer(
          send(
            {
              ...stopped,
              state: {
                ...stopped.state,
                settles: [...stopped.state.settles, directive.directiveId],
              },
            },
            { driver: "speech_input", op: "finalize" },
          ),
          directive.directiveId,
          input.now,
        ),
      );
    case "discard_later_input":
    case "release_session":
      // Held while the last answer settles: discarding would drop the opportunity it settles,
      // and the release would end the speech input that settles it.
      return waiting(
        null,
        settling(stopped.state) || stopped.state.held.length > 0
          ? {
              ...stopped,
              state: { ...stopped.state, held: [...stopped.state.held, directive.operation] },
            }
          : carryOutHeld(stopped, directive.operation),
      );
  }
}

/**
 * Ending's settlement of the last answer waits until package 7's drain checkpoint for words heard
 * and not settled, and only package 7's quiet second while none were heard (X8, D22).
 */
function boundLastAnswer(work: Work, directiveId: string, now: number): Work {
  const bounded = clock(
    { ...work, state: { ...work.state, lastAnswer: directiveId } },
    { kind: "set", timer: lastAnswerTimer(directiveId, "last_answer"), at: now + lastAnswerWaitMs },
  );

  return unheard(work.state)
    ? clock(bounded, {
        kind: "set",
        timer: lastAnswerTimer(directiveId, "last_answer_quiet"),
        at: now + lastAnswerQuietMs,
      })
    : bounded;
}

/** Ending's settlement of the last answer was sent and has no outcome yet. */
function settling(state: CascadeState): boolean {
  return state.pending.some((pending) => pending.operation === "settle_last_answer");
}

function carryOutHeld(work: Work, operation: HeldOperation): Work {
  if (operation === "discard_later_input")
    return send(work, { driver: "speech_input", op: "discard" });
  const sessionId = work.state.sessionId;

  return send(
    sessionId === null ? { ...work, state: { ...work.state, releaseOnConnect: true } } : work,
    { driver: "session", op: "release", sessionId },
  );
}

/**
 * Ending's discard and release go out, in order, once its settlement of the last answer has an
 * outcome, or once the Run has ended; until then they are held. The settlement's waits end then.
 */
function sendHeld(work: Work, phase: CarryOutInput["phase"]): Work {
  const ended = phase === "ended" || phase === "delivered";

  if (settling(work.state) && !ended) return work;
  const lastAnswer = work.state.lastAnswer;

  const unbounded =
    lastAnswer === null
      ? work
      : clock(
          clock(
            { ...work, state: { ...work.state, lastAnswer: null } },
            { kind: "clear", timerId: lastAnswerTimer(lastAnswer, "last_answer").id },
          ),
          { kind: "clear", timerId: lastAnswerTimer(lastAnswer, "last_answer_quiet").id },
        );

  const held = unbounded.state.held;

  if (held.length === 0) return unbounded;

  return held.reduce(carryOutHeld, { ...unbounded, state: { ...unbounded.state, held: [] } });
}

function abandonProcedures(work: Work): Work {
  const running = work.state.running;
  const cleared = running === null ? work : clearWait(work, running);

  return { ...cleared, state: { ...cleared.state, running: null, queued: [] } };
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

    if (step.kind === "send") {
      current = send(
        withRunning(current, { ...running, next: running.next + 1 }),
        step.command,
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
    current = withRunning(passed, {
      ...running,
      next: running.next + 1,
      armed: false,
    });

    if (step.wait === "input_settled")
      current = {
        ...current,
        state: {
          ...current.state,
          settled: current.state.settled.filter((id) => id !== running.procedureId),
        },
      };
  }

  throw new Error("a procedure did not reach a wait");
}

function satisfied(state: CascadeState, procedure: Procedure, wait: Wait): boolean {
  const output = procedure.outputId === null ? null : outputOf(state, procedure.outputId);

  switch (wait) {
    case "answer":
      return output?.model === "streaming" || output?.model === "completed";
    case "model_end":
      return output?.model === "completed";
    case "first_audio":
      return output?.delivery === "started" || output?.delivery === "stopped";
    case "delivery_end":
      return output?.delivery === "stopped";
    case "input_settled":
      return state.settled.includes(procedure.procedureId);
  }
}

function startIntent(work: Work, intent: Intent): Work {
  if (intent.kind === "closing")
    return withRunning(work, closingProcedure(intent.farewell, intent.closingOutputId));
  const sentence = sentenceOf(intent.source);

  if (sentence !== null) {
    const [named, outputId] = nextOutputId(work);

    return withRunning(named, sentenceProcedure(outputId, sentence));
  }

  const view = work.state.view;

  return view === null ? work : startReply(work, view);
}

/** A model reply from the given view and the history as it stands. */
function startReply(work: Work, view: View): Work {
  const [named, outputId] = nextOutputId(work);
  const tools = toolsOf(view);

  const request: ModelRequest = {
    history: requestHistory(named.state),
    instructions: view.instructions,
    tools,
    toolChoice: "auto",
  };

  const output: CascadeOutput = {
    outputId,
    replies: true,
    account: null,
    step: view.stepLabel,
    offered: tools.map((tool) => tool.name),
    stage: "requested",
    model: "none",
    unsent: "",
    itemEnded: false,
    submitted: "",
    delivery: "pending",
    playbackEndsAt: null,
    keptResponse: null,
  };

  return withRunning(
    { ...named, state: { ...named.state, outputs: [...named.state.outputs, output] } },
    replyProcedure(outputId, request),
  );
}

function nextOutputId(work: Work): readonly [Work, string] {
  const created = work.state.outputsCreated + 1;

  return [{ ...work, state: { ...work.state, outputsCreated: created } }, `out-${String(created)}`];
}

function queue(work: Work, queued: CascadeState["queued"]): Work {
  return { ...work, state: { ...work.state, queued } };
}

function withRunning(work: Work, running: Procedure): Work {
  return { ...work, state: { ...work.state, running } };
}

function clearWait(work: Work, procedure: Procedure): Work {
  const step = procedure.steps[procedure.next];

  if (step?.kind !== "await" || !procedure.armed) return work;

  return clock(work, { kind: "clear", timerId: waitTimer(procedure.procedureId, step.wait).id });
}

/** Sends a command, keeping the bookkeeping it implies. */
function send(work: Work, command: CascadeCommand, by: Procedure | null = null): Work {
  const sent: Work = { ...work, commands: [...work.commands, command] };

  switch (command.op) {
    case "respond":
      return {
        ...sent,
        state: withOutput(sent.state, command.responseId, (output) => ({
          ...output,
          model: "requested",
        })),
      };
    case "synthesize":
      return outputOf(sent.state, command.outputId) === null
        ? withSentence(
            sent,
            command.outputId,
            command.text,
            by?.procedureId === closingProcedureId ? closingStep : currentStep(sent.state),
          )
        : sent;
    case "finalize":
      return by === null
        ? sent
        : { ...sent, state: { ...sent.state, settles: [...sent.state.settles, by.procedureId] } };
    case "cancel":
    case "discard":
    case "finish":
    case "listen":
    case "open":
    case "release":
    case "stop":
      return sent;
  }
}

/** A sentence is submitted whole: it is its output's text from the start. */
function withSentence(work: Work, outputId: string, text: string, step: string): Work {
  const output: CascadeOutput = {
    outputId,
    replies: false,
    account: null,
    step,
    offered: [],
    stage: "requested",
    model: "none",
    unsent: "",
    itemEnded: false,
    submitted: text,
    delivery: "pending",
    playbackEndsAt: null,
    keptResponse: null,
  };

  return {
    ...work,
    state: {
      ...work.state,
      outputs: [...work.state.outputs, output],
      history: [...work.state.history, { role: "interviewer", text, outputId, cut: false }],
    },
  };
}

/** A reply's text goes to synthesis as it arrives; once complete, it joins the history. */
function forwardText(work: Work, procedureId: string): Work {
  const running = work.state.running;
  const outputId = running?.procedureId === procedureId ? running.outputId : null;
  const output = outputId === null ? null : outputOf(work.state, outputId);

  if (output === null || output.stage === "cut") return work;

  const forwarded =
    output.unsent === ""
      ? work
      : send(
          {
            ...work,
            state: withOutput(work.state, output.outputId, (current) => ({
              ...current,
              unsent: "",
              submitted: current.submitted + current.unsent,
            })),
          },
          { driver: "output", op: "synthesize", outputId: output.outputId, text: output.unsent },
        );

  const updated = outputOf(forwarded.state, output.outputId);
  const text = updated?.submitted.trim() ?? "";
  const inHistory = forwarded.state.history.some((entry) => entry.outputId === output.outputId);

  if (updated?.model !== "completed" || text === "" || inHistory) return forwarded;

  return {
    ...forwarded,
    state: {
      ...forwarded.state,
      history: [
        ...forwarded.state.history,
        { role: "interviewer", text, outputId: output.outputId, cut: false },
      ],
    },
  };
}

// Cuts (X3, the move wins, Ending's cancel).

/**
 * What a cut does to a model response still running: cancel it, or let it run on to its end, so
 * that its usage is reported while nothing more of it is heard (D17, D29).
 */
type ResponseOnCut = "cancelled" | "runs_on";

function cutInFlight(
  work: Work,
  response: (output: CascadeOutput) => ResponseOnCut = () => "cancelled",
): Work {
  return work.state.outputs
    .filter((output) => output.stage !== "played" && output.stage !== "cut")
    .reduce((current, output) => cutOutput(current, output.outputId, response(output)), work);
}

/** Stops an output wherever it got, and marks it cut. */
function cutOutput(work: Work, outputId: string, response: ResponseOnCut = "cancelled"): Work {
  const output = outputOf(work.state, outputId);

  if (output === null || output.stage === "played" || output.stage === "cut") return work;
  const commands: CascadeCommand[] = [];
  const responding = output.model === "requested" || output.model === "streaming";

  if (responding && response === "cancelled")
    commands.push({ driver: "model", op: "cancel", responseId: outputId });
  commands.push(
    output.delivery === "stopped"
      ? { driver: "output", op: "stop", outputId }
      : { driver: "output", op: "cancel", outputId },
  );
  const running = work.state.running;

  const aborted =
    running?.outputId === outputId
      ? { ...clearWait(work, running), state: { ...work.state, running: null } }
      : work;

  const kept: Work =
    responding && response === "runs_on"
      ? {
          ...aborted,
          state: withOutput(aborted.state, outputId, (current) => ({
            ...current,
            keptResponse: "running",
          })),
        }
      : aborted;

  return commands.reduce((current, command) => send(current, command), markCut(kept, outputId));
}

/** The output is cut: its stage, its history entry, the Record's mark, its playback wait. */
function markCut(work: Work, outputId: string): Work {
  const output = outputOf(work.state, outputId);

  if (output === null) return work;

  const state: CascadeState = {
    ...withOutput(work.state, outputId, (current) => ({ ...current, stage: "cut" })),
    history: work.state.history.map((entry) =>
      entry.outputId === outputId ? { ...entry, cut: true } : entry,
    ),
  };

  return clock(
    {
      ...work,
      state,
      cut: [...work.cut, { outputId, step: output.step, text: output.submitted.trim() }],
    },
    { kind: "clear", timerId: playbackEndTimer(outputId).id },
  );
}

function clock(work: Work, request: ClockRequest): Work {
  return { ...work, clock: [...work.clock, request] };
}
