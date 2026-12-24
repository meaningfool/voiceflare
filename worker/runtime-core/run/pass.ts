/**
 * The pass: the handling of one event. It takes one entry from the inbox and runs Translate,
 * Design, Lifecycle, Carry out and Record in that order; each stage receives what the stages
 * before it produced and nothing flows back. Which stages an event visits, and how,
 * comes from the route table alone. Stages are pure; only the pass reads and writes stored state
 *. Its output is data: one write if stored state changed, then the commands.
 * Stages return their input unchanged when nothing changed, so the pass tells what changed by
 * reference, piece by piece; the Record's change is what this pass filed in it, so a host can
 * append it instead of rewriting the whole Record.
 * Stored: the Lifecycle and the Record. In memory: the Design, the Performer, the inbox and the
 * clock's timers. When the Run leaves live the Design is dropped with its timers. A
 * tool call reaches the Design only when the view its reply started from offered the tool and its
 * output was not cut, and a participant commit only when the execution did not ignore it as
 * spoken over the agent. Timers are routed by their owner and type, and each owner
 * sees only its own. How much of each output Carry out cut was delivered goes to the front of the
 * inbox, as a Design-only event no Translate sees, while the Design lives: the Design hears of the
 * cut before anything else the message that caused it held. A Design's `observe` moves go to Carry
 * out with its speech moves; the answers come back as their own event. The turn decision a Design
 * made in the pass goes out in the pass's report, for the host to log, and is never stored. The pass writes the execution handle as the Performer
 * now holds it. The Record files the result warnings the execution reports with its
 * events and as it carries out directives, the usage it reports, how settling the
 * last answer came out, each output's first words, its whole text when the execution knows it
 * before the end, and an output the provider cut, with the text it had then; after a
 * restart, usage the lost execution had not reported is unknown, and an output that had words
 * and whose text the Record does not have is lost.
 *
 * run/ is the composition root: the Lifecycle, the Record, the Design API and the execution
 * contract each declare their own inputs and outputs, and the compiler checks here that the
 * values handed across fit.
 *
 * Piece: run
 * Implements: S2
 */
import type { Decision, DesignEvent } from "../designs/api/design.ts";
import type { ProposalOf } from "../designs/api/proposal.ts";
import type { DriverEvent, ResultWarning } from "../executions/contract/events.ts";
import type { SpeechMove } from "../executions/contract/moves.ts";
import type {
  CutOutput,
  Execution,
  Performer,
  TranslateInput,
} from "../executions/contract/performer.ts";
import {
  isCut,
  silentPlayback,
  wasOffered,
  type PlaybackState,
} from "../executions/contract/playback.ts";
import {
  keepExecutionHandle,
  lifecycleStep,
  outstandingOperation,
  type LifecycleEvent,
  type LifecycleOutput,
  type LifecycleState,
} from "../lifecycle/lifecycle.ts";
import { beforeEnded, type Phase } from "../lifecycle/phases.ts";
import type { LifecycleTimerTag } from "../lifecycle/timers.ts";
import {
  recordStep,
  type RecordFact,
  type RecordInput,
  type RecordState,
  type ToolCallDisposition,
} from "../record/record.ts";
import type { DeliveredResult } from "../record/result.ts";
import { clearTimer, setTimer, withoutOwner, type Clock } from "./clock.ts";
import { routeKeyOf, type DeliveryEvent, type RouteKey, type RunEvent } from "./events.ts";
import type { DesignFault, DesignHost, HostMove } from "./faultHarness.ts";
import { takeNext, waitAtFront, type Inbox, type PassEntry } from "./inbox.ts";
import {
  designHears,
  lifecycleHears,
  routeFor,
  type DesignHeardKey,
  type LifecycleHeardKey,
  type Route,
} from "./routeTable.ts";

export type Stored = Readonly<{ lifecycle: LifecycleState; record: RecordState }>;

export type RunMemory<Raw, Command> = Readonly<{
  execution: Execution<Raw, Command>;
  performer: Performer<Raw, Command> | null;
  design: DesignHost | null;
  /** The Design's opening moves, held until the Run goes live. */
  opening: readonly HostMove[];
  inbox: Inbox<Raw>;
  clock: Clock;
}>;

export type Run<Raw, Command> = Readonly<{ stored: Stored; memory: RunMemory<Raw, Command> }>;

/** What goes out after the write: driver commands and the result to deliver. */
export type Act<Command> = Readonly<{
  commands: readonly Command[];
  deliver: DeliveredResult | null;
}>;

type StageId = "S1" | "S2" | "S3" | "S4" | "S5";

type PassReport = Readonly<{
  event: RouteKey | null;
  stages: readonly StageId[];
  fault: DesignFault | null;
  /**
   * The provider failure this pass heard, so a host can name it in its diagnostics:
   * its code, or null for a lost connection; null when the pass heard none.
   */
  failure: Readonly<{ code: string | null }> | null;
  /** The turn decision the Design made in this pass, checked; null when it made none. */
  decision: Decision | null;
}>;

export type PassResult<Raw, Command> = Readonly<{
  run: Run<Raw, Command>;
  /**
   * The driver message this pass handled, itself or one of the events translated from it, so a
   * host can name it; null for any other event.
   */
  message: Raw | null;
  /** The stored state to write, or null when this pass changed nothing stored. */
  write: Stored | null;
  /**
   * What this pass filed in the Record, when it changed it: replaying every change on an empty
   * Record rebuilds it, so a host can append it rather than rewrite the whole Record.
   */
  recordChange: RecordInput | null;
  act: Act<Command>;
  report: PassReport;
}>;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** A Design event's route key: the time-limit notice is the Lifecycle's `TimeLimit` timer. */
type DesignKey<Kind> = Kind extends "time_limit"
  ? "timer_fired:lifecycle:TimeLimit"
  : Kind extends "timer_fired"
    ? "timer_fired:design"
    : Kind;

/** The events the route table sends to the Design are exactly those the Design API declares. */
void (true satisfies Same<DesignHeardKey, DesignKey<DesignEvent["kind"]>>);

type LifecycleKey<Event> =
  Event extends Readonly<{ kind: "timer_fired" }>
    ? `timer_fired:lifecycle:${LifecycleTimerTag}`
    : Event extends Readonly<{ kind: infer Kind }>
      ? Kind
      : never;

/** The events the route table sends to the Lifecycle are exactly those it declares. */
void (true satisfies Same<LifecycleHeardKey, LifecycleKey<LifecycleEvent>>);

/** Takes the next entry from the inbox at `now` and runs one pass for it, or returns null. */
export function runNextPass<Raw, Command>(
  run: Run<Raw, Command>,
  now: number,
): PassResult<Raw, Command> | null {
  const taken = takeNext(run.memory.inbox, run.memory.clock, run.stored.lifecycle.timers, now);

  if (taken === null) return null;
  const memory: RunMemory<Raw, Command> = { ...run.memory, inbox: taken.inbox, clock: taken.clock };

  return runPass({ ...run, memory }, taken.entry, now);
}

function runPass<Raw, Command>(
  run: Run<Raw, Command>,
  entry: PassEntry<Raw>,
  now: number,
): PassResult<Raw, Command> {
  const s1 = translateStage(run.memory, entry);
  const message = messageOf(entry);

  if (s1.event === null) {
    return {
      run: { ...run, memory: s1.memory },
      message,
      write: null,
      recordChange: null,
      act: { commands: [], deliver: null },
      report: {
        event: null,
        stages: s1.visited ? ["S1"] : [],
        fault: null,
        failure: null,
        decision: null,
      },
    };
  }

  const route = routeFor(routeKeyOf(s1.event));
  const phaseBefore = run.stored.lifecycle.phase;
  const s2 = designStage(s1, route, phaseBefore);
  const s3 = lifecycleStage(run.stored.lifecycle, s1, s2, route, now);
  const s4 = carryOutStage(s1, s2, s3, route, phaseBefore, now);
  const s5 = recordStage(run.stored, s1, s2, s3, s4, route);

  // The execution handle as the Performer now holds it, written with the Lifecycle.
  const lifecycle = keepExecutionHandle(s3.output.state, s4.memory.performer?.handle ?? null);
  const stored: Stored = { lifecycle, record: s5.record };
  const deliver = s3.output.deliver ? s5.record.result : null;
  const stages: StageId[] = [];

  if (s1.visited) stages.push("S1");

  if (s2.visited) stages.push("S2");

  if (s3.visited) stages.push("S3");

  if (s4.visited) stages.push("S4");

  if (s5.visited) stages.push("S5");
  // Stages return their input unchanged when nothing changed, so each piece compares by reference.
  const lifecycleChanged = lifecycle !== run.stored.lifecycle;
  const recordChanged = s5.record !== run.stored.record;

  return {
    run: { stored: lifecycleChanged || recordChanged ? stored : run.stored, memory: s4.memory },
    message,
    write: lifecycleChanged || recordChanged ? stored : null,
    recordChange: recordChanged ? s5.input : null,
    act: { commands: s4.commands, deliver },
    report: {
      event: routeKeyOf(s1.event),
      stages,
      fault: s2.fault,
      failure: failureOf(s1.event),
      decision: s2.decision,
    },
  };
}

/** The driver message an entry holds, or the one its event was translated from. */
function messageOf<Raw>(entry: PassEntry<Raw>): Raw | null {
  switch (entry.kind) {
    case "raw":
      return entry.raw;
    case "translated":
      return entry.from;
    case "event":
      return null;
  }
}

function failureOf(event: RunEvent): PassReport["failure"] {
  if (event.kind === "provider_failure") return { code: event.code };

  return event.kind === "connection_lost" ? { code: null } : null;
}

// S1 Translate: one typed event per pass; the playback state for it.

type S1<Raw, Command> = Readonly<{
  visited: boolean;
  memory: RunMemory<Raw, Command>;
  event: RunEvent | null;
  playback: PlaybackState;
}>;

function translateStage<Raw, Command>(
  memory: RunMemory<Raw, Command>,
  entry: PassEntry<Raw>,
): S1<Raw, Command> {
  const performer = memory.performer;

  switch (entry.kind) {
    case "event": {
      // A Performer's timer goes to Translate, which reports the event its type names.
      const event = entry.event;

      if (
        routeFor(routeKeyOf(event)).translate === "–" ||
        event.kind !== "timer_fired" ||
        event.timer.owner !== "performer"
      )
        return { visited: false, memory, event, playback: playbackOf(performer) };

      return translated(
        memory,
        { kind: "timer", timer: { id: event.timer.id, body: event.timer.body } },
        null,
      );
    }

    case "translated":
      // What Carry out reported of an output it cut is no driver's: no Translate sees it.
      if (entry.event.source !== "driver")
        return { visited: false, memory, event: entry.event, playback: playbackOf(performer) };

      return performer === null
        ? { visited: false, memory, event: null, playback: silentPlayback }
        : tracked(memory, performer, entry.event, [], entry.from);
    case "raw":
      return translated(memory, { kind: "raw", raw: entry.raw }, entry.raw);
  }
}

function translated<Raw, Command>(
  memory: RunMemory<Raw, Command>,
  input: TranslateInput<Raw>,
  from: Raw | null,
): S1<Raw, Command> {
  // Without a Performer (after a restart, before a fresh one exists) a driver message means nothing.
  if (memory.performer === null)
    return { visited: false, memory, event: null, playback: silentPlayback };
  const translation = memory.performer.translate(input);
  const [first, ...others] = translation.events;

  if (first === undefined)
    return {
      visited: true,
      memory: { ...memory, performer: translation.performer },
      event: null,
      playback: translation.performer.playback,
    };

  return tracked(memory, translation.performer, first, others, from);
}

function tracked<Raw, Command>(
  memory: RunMemory<Raw, Command>,
  performer: Performer<Raw, Command>,
  event: DriverEvent,
  waiting: readonly DriverEvent[],
  from: Raw | null,
): S1<Raw, Command> {
  const next = performer.track(event);

  return {
    visited: true,
    memory: { ...memory, performer: next, inbox: waitAtFront(memory.inbox, waiting, from) },
    event,
    playback: next.playback,
  };
}

// S2 Design: only while live, and only for what the route table lets it hear.

type S2 = Readonly<{
  visited: boolean;
  design: DesignHost | null;
  proposal: ProposalOf<HostMove> | null;
  fault: DesignFault | null;
  disposition: ToolCallDisposition | null;
  decision: Decision | null;
}>;

function designStage<Raw, Command>(s1: S1<Raw, Command>, route: Route, phase: Phase): S2 {
  const design = s1.memory.design;
  const event = s1.event;

  const quiet = (disposition: ToolCallDisposition | null): S2 => ({
    visited: false,
    design,
    proposal: null,
    fault: null,
    disposition,
    decision: null,
  });

  const heard = event === null || !designHears(route) ? null : designEventOf(event);

  if (heard === null) return quiet(null);

  if (phase !== "live" || design === null) return quiet("not_live");

  if (route.design === "if offered and not cut" && "outputId" in heard) {
    if (isCut(s1.playback, heard.outputId)) return quiet("cut_output");

    // A call is checked against the view its reply started from, not the current one.
    if (heard.kind === "tool_call" && !wasOffered(s1.playback, heard.outputId, heard.name))
      return quiet("not_offered");
  }

  const answer = design.on(heard);

  if (!answer.ok)
    return {
      visited: true,
      design,
      proposal: { kind: "request", request: { kind: "fail", cause: "design_fault" } },
      fault: answer.fault,
      disposition: "to_design",
      decision: null,
    };

  return {
    visited: true,
    design: answer.value.host,
    proposal: answer.value.proposal,
    fault: null,
    disposition: "to_design",
    decision: answer.value.decision,
  };
}

/**
 * The Design's own view of an event its row lets it hear: the Lifecycle's `TimeLimit` is the
 * time-limit notice, and the Design's timer comes back as it set it.
 */
function designEventOf(event: RunEvent): DesignEvent<unknown> | null {
  switch (event.kind) {
    case "participant_turn_ended":
    case "participant_text_final":
      // Speech the execution ignored, spoken over the agent, is no turn.
      return event.ignored ? null : event;
    case "tool_call":
    case "output_started":
    case "output_ended":
    case "output_delivery_cut":
    case "observation_result":
      return event;
    case "timer_fired":
      if (event.timer.owner === "design")
        return { source: "clock", kind: "timer_fired", timer: event.timer };

      return event.timer.owner === "lifecycle" ? { source: "clock", kind: "time_limit" } : null;
    case "acknowledgement":
    case "browser_audio_ready":
    case "browser_presence_report":
    case "connection_lost":
    case "delivery_outcome":
    case "ending_operation_outcome":
    case "execution_connected":
    case "input_gate_opened":
    case "output_audio_complete":
    case "output_cut":
    case "output_played":
    case "output_text_final":
    case "output_words_produced":
    case "participant_started_speaking":
    case "participant_words_heard":
    case "provider_failure":
    case "restart":
    case "stop":
    case "usage_reported":
      return null;
  }
}

// S3 Lifecycle: applies the proposal, or handles its own event, as the route table says.

type S3 = Readonly<{ visited: boolean; output: LifecycleOutput<HostMove> }>;

function lifecycleStage<Raw, Command>(
  state: LifecycleState,
  s1: S1<Raw, Command>,
  s2: S2,
  route: Route,
  now: number,
): S3 {
  const context = { now, playback: s1.playback };

  const idle: S3 = {
    visited: false,
    output: { state, moves: [], directives: [], warnings: [], deliver: false },
  };

  const event = s1.event === null || !lifecycleHears(route) ? null : lifecycleEventOf(s1.event);

  switch (route.lifecycle) {
    case "–":
    case "as that event's row":
      return idle;
    case "applies the proposal":
      return s2.proposal === null
        ? idle
        : {
            visited: true,
            output: lifecycleStep(state, { kind: "proposal", proposal: s2.proposal }, context),
          };
    case "goes live when all are in": {
      if (event === null) return idle;
      const opening = s1.memory.opening;
      const proposal = opening.length === 0 ? null : { kind: "moves" as const, moves: opening };

      return {
        visited: true,
        output: lifecycleStep(state, { kind: "event", event, proposal }, context),
      };
    }

    case "yes":
      return event === null
        ? idle
        : {
            visited: true,
            output: lifecycleStep(state, { kind: "event", event, proposal: s2.proposal }, context),
          };
  }
}

/** The Lifecycle's own view of an event its row lets it handle: its timers are its own type. */
function lifecycleEventOf(event: RunEvent): LifecycleEvent | null {
  switch (event.kind) {
    case "timer_fired":
      return event.timer.owner === "lifecycle" ? { kind: "timer_fired", timer: event.timer } : null;
    case "browser_audio_ready":
    case "execution_connected":
    case "stop":
    case "browser_presence_report":
    case "output_cut":
    case "output_played":
    case "provider_failure":
    case "connection_lost":
    case "ending_operation_outcome":
    case "delivery_outcome":
    case "restart":
      return event;
    case "participant_started_speaking":
      return { kind: "participant_started_speaking", ignored: event.ignored };
    case "acknowledgement":
    case "input_gate_opened":
    case "output_audio_complete":
    case "output_delivery_cut":
    case "output_ended":
    case "output_started":
    case "output_text_final":
    case "output_words_produced":
    case "observation_result":
    case "participant_text_final":
    case "participant_turn_ended":
    case "participant_words_heard":
    case "tool_call":
    case "usage_reported":
      return null;
  }
}

// S4 Carry out: the Performer carries out speech and observation moves and directives; the run
// arms design timers in memory, and puts what Carry out reported of the outputs it cut at the
// front of the inbox while the Design lives.

type S4<Raw, Command> = Readonly<{
  visited: boolean;
  memory: RunMemory<Raw, Command>;
  commands: readonly Command[];
  cut: readonly CutOutput[];
  warnings: readonly ResultWarning[];
}>;

function carryOutStage<Raw, Command>(
  s1: S1<Raw, Command>,
  s2: S2,
  s3: S3,
  route: Route,
  phaseBefore: Phase,
  now: number,
): S4<Raw, Command> {
  const lifecycle = s3.output.state;
  const designKept = lifecycle.phase === "starting" || lifecycle.phase === "live";
  // The Design is dropped when the Run leaves live, with its timers; the opening moves once
  // the Run leaves starting.
  const dropped = s2.design !== null && !designKept;

  const memory: RunMemory<Raw, Command> = {
    ...s1.memory,
    design: designKept ? s2.design : null,
    clock: dropped ? withoutOwner(s1.memory.clock, "design") : s1.memory.clock,
    opening: lifecycle.phase === "starting" ? s1.memory.opening : [],
  };

  if (route.carryOut === "–")
    return { visited: false, memory, commands: [], cut: [], warnings: [] };

  const performer =
    route.carryOut === "fresh, if not yet ended"
      ? beforeEnded(phaseBefore)
        ? memory.execution.fresh(lifecycle.executionHandle)
        : null
      : memory.performer;

  const moves = s3.output.moves;

  const carried =
    performer === null
      ? null
      : performer.carryOut({
          phase: lifecycle.phase,
          event: s1.event !== null && s1.event.source === "driver" ? s1.event : null,
          moves: moves.filter(isSpeechMove),
          directives: s3.output.directives,
          view: memory.design?.view ?? null,
          now,
        });

  let clock = memory.clock;

  if (!dropped)
    for (const move of moves) {
      if (move.kind === "set_timer")
        clock = setTimer(clock, {
          at: now + move.afterMs,
          timer: { id: move.timer.id, owner: "design", body: move.timer.body },
        });

      if (move.kind === "clear_timer") clock = clearTimer(clock, "design", move.timerId);
    }

  for (const request of carried?.clock ?? [])
    clock =
      request.kind === "set"
        ? setTimer(clock, { at: request.at, timer: { ...request.timer, owner: "performer" } })
        : clearTimer(clock, "performer", request.timerId);

  // How much of each output cut was delivered is the Design's alone: it waits at the inbox's very
  // front while the Design lives, so the Design hears of the cut first.
  const delivered: readonly DeliveryEvent[] =
    lifecycle.phase === "live" && memory.design !== null
      ? (carried?.delivered ?? []).map((delivery) => ({
          source: "execution",
          kind: "output_delivery_cut",
          ...delivery,
        }))
      : [];
  const inbox = delivered.length === 0 ? memory.inbox : waitAtFront(memory.inbox, delivered, null);

  return {
    visited: true,
    memory: { ...memory, performer: carried?.performer ?? performer, clock, inbox },
    commands: carried?.commands ?? [],
    cut: carried?.cut ?? [],
    warnings: carried?.warnings ?? [],
  };
}

function isSpeechMove(move: HostMove): move is Extract<HostMove, SpeechMove> {
  return move.kind === "speak" || move.kind === "cut" || move.kind === "observe";
}

// S5 Record: files what this pass established; freezes the result once the Run has ended.

type S5 = Readonly<{ visited: boolean; record: RecordState; input: RecordInput }>;

function recordStage<Raw, Command>(
  before: Stored,
  s1: S1<Raw, Command>,
  s2: S2,
  s3: S3,
  s4: S4<Raw, Command>,
  route: Route,
): S5 {
  const lifecycle = s3.output.state;
  const end = lifecycle.end;

  const ended =
    end !== null && (lifecycle.phase === "ended" || lifecycle.phase === "delivered")
      ? { reason: end.reason, outcome: end.outcome }
      : null;

  const event = s1.event;
  // Warnings in the order they arose: those the execution reports
  // with its event, then what the Lifecycle adds, then those that carrying out its directives
  // gives rise to.
  const reported = event !== null && "warnings" in event ? event.warnings : [];

  // An output the provider cut on its own is filed cut with the text it had then, as one Carry
  // out cut is.
  const providerCut: readonly CutOutput[] =
    event?.kind === "output_cut"
      ? [{ outputId: event.outputId, step: event.step, text: event.text }]
      : [];

  const input: RecordInput = {
    fact: event === null ? null : recordFactOf(event, s2.disposition, before.lifecycle),
    cut: [...providerCut, ...s4.cut],
    warnings: [...reported, ...s3.output.warnings, ...s4.warnings],
    diagnostic:
      s2.fault === null
        ? null
        : { kind: "design_fault", stage: s2.fault.stage, message: s2.fault.message },
    ended,
  };

  return { visited: route.record === "yes", record: recordStep(before.record, input), input };
}

function recordFactOf(
  event: RunEvent,
  disposition: ToolCallDisposition | null,
  lifecycle: LifecycleState,
): RecordFact | null {
  switch (event.kind) {
    case "usage_reported":
      return { kind: "usage", usage: event.usage, output: event.output };
    case "ending_operation_outcome":
      // Final-input evidence: how settling the last answer came out, for the attempt outstanding.
      return outstandingOperation(lifecycle, event.directiveId) === "settle_last_answer"
        ? {
            kind: "final_input",
            outcome: event.outcome,
            settlement: event.settlement,
            timedOut: event.timedOut,
            commitId: event.commitId,
          }
        : null;
    case "restart":
      // Usage the lost execution had not yet reported is unknown, and an output that had
      // words the Record does not have yet is lost with it.
      return beforeEnded(lifecycle.phase) ? { kind: "restart" } : null;
    case "output_words_produced":
      // An execution reports no words for an output already cut.
      return { kind: "agent_words", outputId: event.outputId, replyId: event.replyId };
    case "participant_turn_ended":
    case "participant_words_heard":
      return {
        kind: "participant_commit",
        commitId: event.commitId,
        step: event.step,
        ignored: event.ignored,
      };
    case "participant_text_final":
      return {
        kind: "participant_text",
        commitId: event.commitId,
        step: event.step,
        text: event.text,
        ignored: event.ignored,
      };
    case "output_text_final":
    case "output_ended":
      // A text known before the end is filed then; the end files the same text again (an
      // execution reports none for an output already cut).
      return {
        kind: "agent_text",
        outputId: event.outputId,
        step: event.step,
        text: event.text,
      };
    case "tool_call":
      return {
        kind: "tool_call",
        callId: event.callId,
        name: event.name,
        outputId: event.outputId,
        step: event.step,
        disposition: disposition ?? "not_live",
      };
    case "acknowledgement":
    case "browser_audio_ready":
    case "browser_presence_report":
    case "connection_lost":
    case "delivery_outcome":
    case "execution_connected":
    case "input_gate_opened":
    case "output_audio_complete":
    // Filed as a cut, with the text it had then (recordStage).
    case "output_cut":
    // The Design's alone: Carry out filed the cut itself.
    case "output_delivery_cut":
    // The Design's alone: an observation files nothing.
    case "observation_result":
    case "output_played":
    case "output_started":
    case "participant_started_speaking":
    case "provider_failure":
    case "stop":
    case "timer_fired":
      return null;
  }
}

function playbackOf<Raw, Command>(performer: Performer<Raw, Command> | null): PlaybackState {
  return performer?.playback ?? silentPlayback;
}
