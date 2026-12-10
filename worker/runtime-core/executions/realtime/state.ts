/**
 * The Realtime Performer's state, in memory only (R12): the view the Design wants and the session
 * last sent to OpenAI (the desired provider state and what the provider was told, X5); the view
 * as OpenAI has acknowledged it, which every reply starts from (X1, X4); the session updates not
 * yet acknowledged, in the order sent; every output, from when it was asked for or, for a reply
 * OpenAI started on its own, created, with the procedure that asked for it, OpenAI's response
 * once it exists and that response's items, how far it got and its transcript; the participant's
 * commits, each with the step
 * current when it was committed (X7); the procedure running and those waiting; the Ending
 * operations waiting for an answer; and what the execution handle keeps (R12): the call's id,
 * whether speech is buffered, whether the answer last committed still awaits its transcript and
 * whether the side connection is open; the speech started over the agent while the Run does
 * not allow interruption, and whether a reply from an ignored commit is still to be cancelled
 * (D9); with what follows from them for Ending's warnings (D22):
 * whether events the side connection carried may be missing, whether Ending closed input, and
 * which speech starts the side connection has already carried.
 * Translate (S1) and Carry out (S4) both read it; each returns a new value.
 *
 * OpenAI keeps the conversation, and truncates a cut output to what was heard: the Performer
 * keeps no history.
 *
 * Piece: executions/realtime
 * Implements: X7, X5, R12, D22, D9
 */
import type { EndingOperation, Farewell } from "../contract/directives.ts";
import type { Interruption } from "../contract/interruption.ts";
import type { OutputPlayback, OutputStage, PlaybackState } from "../contract/playback.ts";
import { PerformerTimer, type PerformerTimerValue } from "../contract/timers.ts";
import type { View } from "../contract/view.ts";
import { readHandle, storedHandle } from "./handle.ts";
import type { SessionConfig } from "./messages.ts";

/**
 * A Run's settings: the turn detection they choose, a semantic VAD and its eagerness,
 * and whether the participant may interrupt the agent, which Start sets for every
 * execution (D9).
 */
export type RealtimeSettings = Readonly<{
  turnDetection: Readonly<{ type: string; eagerness: string }>;
  interruption: Interruption;
}>;

/**
 * What a reply starts from: the step label and the tools of a view (X4), and whether the session
 * that carries it has OpenAI start replies on its own (X1).
 */
export type ViewSnapshot = Readonly<{
  stepLabel: string;
  offered: readonly string[];
  automatic: boolean;
}>;

type AudioProgress = "none" | "playing" | "stopped" | "cleared";

export type RealtimeOutput = Readonly<{
  outputId: string;
  /** OpenAI's response, once it created it; null while the reply is only asked for. */
  responseId: string | null;
  step: string;
  offered: readonly string[];
  stage: OutputStage;
  /** OpenAI is producing it: created, and no `response.done` yet. */
  generating: boolean;
  audio: AudioProgress;
  transcript: string;
  /** The procedure that asked for it, or null for a reply OpenAI started on its own. */
  requestedBy: string | null;
  /**
   * The event id of the `response.create` that asked for it, so that the side connection
   * reporting that request unsent names it; null for a reply OpenAI started on its own.
   */
  requestEventId: string | null;
  /** The items of OpenAI's response, as it added them: the one it truncates names its output. */
  items: readonly string[];
}>;

/** What a procedure waits for: a condition on the state that the provider's answers make true. */
export type Wait = "idle" | "updates_acknowledged" | "created" | "input_settled";

/** How a session update sets turn detection: the step's own, or closed. */
export type Turns = "current" | "closed";

export type ProcedureStep =
  | Readonly<{ kind: "update"; turns: Turns }>
  | Readonly<{ kind: "respond" }>
  | Readonly<{ kind: "respond_closing"; sentence: string }>
  | Readonly<{ kind: "commit_input" }>
  | Readonly<{ kind: "await"; wait: Wait; timeoutMs: number | null }>;

/** A procedure as data: its steps, how far it got, its wait's timer and what it sent. */
export type Procedure = Readonly<{
  procedureId: string;
  steps: readonly ProcedureStep[];
  next: number;
  armed: boolean;
  /** The event ids of the commands it sent, so a provider error naming one fails it. */
  sent: readonly string[];
}>;

/** A procedure waiting for its turn: built when it starts, from what is current then (X5). */
export type Intent =
  | Readonly<{ kind: "reply" }>
  | Readonly<{ kind: "closing"; farewell: Farewell }>;

/** A session update sent and not yet acknowledged, with the view it gives the provider. */
type PendingUpdate = Readonly<{ eventId: string; snapshot: ViewSnapshot | null }>;

/** A committed input item: the step current then, and whether it was ignored (D9). */
type Commit = Readonly<{ itemId: string; step: string; ignored: boolean }>;

/** An Ending operation sent and waiting for the provider's answer. */
export type PendingOperation = Readonly<{
  directiveId: string;
  operation: EndingOperation;
  outputId: string | null;
  /** The committed item whose transcript settles the last answer, once it is known. */
  itemId: string | null;
}>;

export type RealtimeState = Readonly<{
  settings: RealtimeSettings;
  callId: string | null;
  /** The view the Design wants: the desired provider state, besides a procedure's needs (X5). */
  view: View | null;
  /** The session last sent to OpenAI. */
  sent: SessionConfig | null;
  /** The view OpenAI has, as last acknowledged (X1). */
  applied: ViewSnapshot | null;
  updates: readonly PendingUpdate[];
  syncs: number;
  outputs: readonly RealtimeOutput[];
  commits: readonly Commit[];
  /** The item of the participant's speech started and not yet committed. */
  buffered: string | null;
  /**
   * Participant speech started since the last committed item, even once input closed: without
   * it, an item that Ending's commit creates holds no answer and is no transcript item (#1244).
   */
  speechSinceCommit: boolean;
  /**
   * The items whose speech started while the agent spoke and the Run does not allow
   * interruption: their commits are ignored (D9).
   */
  overAgent: readonly string[];
  /**
   * An ignored commit was made: a reply OpenAI starts on its own from it is cancelled before it
   * is heard, until the participant's next commit that counts (D9).
   */
  ignoringReply: boolean;
  /**
   * The event ids of the speech starts the side connection has carried, so that a start arriving
   * again is told apart (D22).
   */
  speechStarts: readonly string[];
  /**
   * The item last committed, while its transcript has not arrived: the answer Ending waits for
   * when no speech is buffered (the held answer).
   */
  awaitingTranscript: string | null;
  inputClosed: boolean;
  /** The Performer asked for a commit: the next committed item answers it. */
  committing: boolean;
  /** A turn ended while live: OpenAI starts the reply on its own (X1). */
  expectingAutomatic: boolean;
  running: Procedure | null;
  queued: readonly Intent[];
  procedures: number;
  /** The identity the Lifecycle named for the closing's output. */
  closingOutputId: string | null;
  /**
   * The closing's farewell reply, once OpenAI ended it on its own after its audio began: its
   * audio ran on past the closing's end, which Ending's cancel of it warns of (D22, #1154).
   */
  leakedOutputId: string | null;
  pending: readonly PendingOperation[];
  /** Ending asked to release while no call existed: hang up the one that connects. */
  releaseOnConnect: boolean;
  /** Whether the side connection is open, as the handle keeps it (R12). */
  sideOpen: boolean;
  /**
   * Events the side connection carried may be missing: it closed when nothing asked for it, or
   * it was open when the Runtime restarted (`provider_observation_gap`).
   */
  observationGap: boolean;
  /** The Run went live, as Carry out was told: only then is there a last answer to settle. */
  wentLive: boolean;
  /**
   * The side connection closed while live, before the closing or Ending closed input: no session
   * carries the settlement of the last answer, so the final input may be incomplete whatever
   * Ending learns.
   */
  lostWhileLive: boolean;
  /** Ending has sent its operations: a closed side connection no longer fails the Run. */
  ending: boolean;
  /** Ending's settlement closed participant input: later speech is not the last answer. */
  endingClosedInput: boolean;
  /** Ending asked to release the call: a close from then on is expected. */
  released: boolean;
  /**
   * Ending asked to release while the last answer was still to be heard: the directive of the
   * settlement the release waits for. The call is hung up once that settlement has an outcome,
   * its wait's expiry included (`lastAnswerTimer`), or once the Run has ended.
   */
  releaseHeld: string | null;
}>;

/** The item a fresh Performer gives speech the handle says was buffered before the restart. */
const restoredItem = "restored-input";

export function initialState(settings: RealtimeSettings): RealtimeState {
  return {
    settings,
    callId: null,
    view: null,
    sent: null,
    applied: null,
    updates: [],
    syncs: 0,
    outputs: [],
    commits: [],
    buffered: null,
    speechSinceCommit: false,
    overAgent: [],
    ignoringReply: false,
    speechStarts: [],
    awaitingTranscript: null,
    inputClosed: false,
    committing: false,
    expectingAutomatic: false,
    running: null,
    queued: [],
    procedures: 0,
    closingOutputId: null,
    leakedOutputId: null,
    pending: [],
    releaseOnConnect: false,
    sideOpen: false,
    observationGap: false,
    wentLive: false,
    lostWhileLive: false,
    ending: false,
    endingClosedInput: false,
    released: false,
    releaseHeld: null,
  };
}

/**
 * A fresh Performer's state after a restart: what the stored handle keeps. The side connection
 * is not opened again: the fresh Performer has none, so nothing it would carry,
 * such as a transcript, can arrive, and one that was open may have carried events now missing.
 */
export function restoredState(settings: RealtimeSettings, stored: string | null): RealtimeState {
  const kept = readHandle(stored);

  return {
    ...initialState(settings),
    callId: kept?.callId ?? null,
    buffered: kept?.inputBuffered === true ? restoredItem : null,
    speechSinceCommit: kept?.inputBuffered === true,
    awaitingTranscript: kept?.awaitedCommit ?? null,
    observationGap: kept?.sideConnectionOpen ?? false,
  };
}

/** The execution handle as the state now holds it: null until the call exists (R12). */
export function handleOf(state: RealtimeState): string | null {
  return state.callId === null ? null : callHandle(state, state.callId);
}

/** The execution handle for this call, with what the state now holds of it (R12). */
export function callHandle(state: RealtimeState, callId: string): string {
  return storedHandle({
    callId,
    inputBuffered: state.buffered !== null,
    awaitedCommit: state.awaitingTranscript,
    sideConnectionOpen: state.sideOpen,
  });
}

export function playbackOf(state: RealtimeState): PlaybackState {
  const outputs: OutputPlayback[] = state.outputs.map(({ outputId, step, offered, stage }) => ({
    outputId,
    step,
    offered,
    stage,
  }));

  return { outputs, audioPlaying: state.outputs.some((output) => output.audio === "playing") };
}

export function outputOf(state: RealtimeState, outputId: string): RealtimeOutput | null {
  return state.outputs.find((output) => output.outputId === outputId) ?? null;
}

export function outputOfResponse(state: RealtimeState, responseId: string): RealtimeOutput | null {
  return state.outputs.find((output) => output.responseId === responseId) ?? null;
}

/** The output whose response OpenAI added this item to, if any. */
export function outputOfItem(state: RealtimeState, itemId: string): RealtimeOutput | null {
  return state.outputs.find((output) => output.items.includes(itemId)) ?? null;
}

/**
 * The reply whose request went out under this event id and that OpenAI has not created, if any:
 * once that request is reported unsent, OpenAI can never create it.
 */
export function outputOfRequest(state: RealtimeState, eventId: string): RealtimeOutput | null {
  return (
    state.outputs.find(
      (output) => output.requestEventId === eventId && output.responseId === null,
    ) ?? null
  );
}

/** The reply a procedure asked for that OpenAI has not created yet, if any. */
export function awaitedOutput(state: RealtimeState, procedureId: string): RealtimeOutput | null {
  return (
    state.outputs.find(
      (output) => output.requestedBy === procedureId && output.responseId === null,
    ) ?? null
  );
}

export function withOutput(
  state: RealtimeState,
  outputId: string,
  change: (output: RealtimeOutput) => RealtimeOutput,
): RealtimeState {
  return {
    ...state,
    outputs: state.outputs.map((output) =>
      output.outputId === outputId ? change(output) : output,
    ),
  };
}

export function currentStep(state: RealtimeState): string {
  return state.view?.stepLabel ?? "none";
}

/** Whether an output is still to be heard: neither played nor cut. */
export function inFlight(output: RealtimeOutput): boolean {
  return output.stage !== "played" && output.stage !== "cut";
}

/**
 * The agent speaks with this output (D9): OpenAI is producing it, or its audio plays, and
 * it was not cut. A reply that ended without audio no longer speaks.
 */
export function speaking(output: RealtimeOutput): boolean {
  return inFlight(output) && (output.generating || output.audio === "playing");
}

/**
 * Whether settling the last answer still waits for the participant's words: speech buffered,
 * which its commit turns into an answer, or an answer committed whose transcript has not arrived.
 */
export function answerAwaited(state: RealtimeState): boolean {
  return awaitedSettlement(state) !== null;
}

/**
 * The event id of the session update with which settling the last answer stops automatic turns:
 * the operation's own id, marked, so that what answers the update names the operation it serves.
 */
export function turnsOffEventId(directiveId: string): string {
  return `${directiveId}.turns`;
}

/**
 * The Ending operation a client event served, by the event's id: the operation's own command, or
 * the session update that stops automatic turns for settling the last answer.
 */
export function pendingOfEvent(
  state: RealtimeState,
  eventId: string,
): PendingOperation | undefined {
  return state.pending.find(
    (pending) =>
      pending.directiveId === eventId ||
      (pending.operation === "settle_last_answer" &&
        turnsOffEventId(pending.directiveId) === eventId),
  );
}

/** The settlement of the last answer, while it still waits for the participant's words. */
export function awaitedSettlement(state: RealtimeState): PendingOperation | null {
  const settle = state.pending.find((pending) => pending.operation === "settle_last_answer");

  return settle !== undefined && (state.buffered !== null || settle.itemId !== null)
    ? settle
    : null;
}

/** A procedure's wait, bounded on the clock (X8, D26). */
export function waitTimer(procedureId: string, wait: Wait): PerformerTimerValue {
  return { id: `wait:${procedureId}`, body: PerformerTimer.cases.Wait.make({ procedureId, wait }) };
}

/** What a held release's `Wait` waits for: the participant's words that settle the last answer. */
export const lastAnswerWait = "last_answer";

/**
 * The wait for the words that settle the last answer, named by the settlement's directive and
 * bounded on the clock as a procedure's wait is (X8, D26): its expiry is that settlement's
 * failure, timed out.
 */
export function lastAnswerTimer(directiveId: string): PerformerTimerValue {
  return {
    id: `wait:${directiveId}`,
    body: PerformerTimer.cases.Wait.make({ procedureId: directiveId, wait: lastAnswerWait }),
  };
}
