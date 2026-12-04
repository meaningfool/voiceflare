/**
 * The Cascade Performer's state, in memory only (R12): what each output has reached with the
 * model, synthesis and the browser; the history the model reads; the participant's text heard
 * since the last commit, or after a restart the commit of words heard before it and never settled,
 * as the handle keeps it; the procedure running and those waiting; the Ending operations waiting
 * for a driver's answer, and those held until the last answer settles (R9), with the waits that
 * bound that settlement (X8); the listening opportunities opened so far, and whether one is open;
 * the Run's interruption setting, and whether the words heard since the last commit started over
 * the interviewer while it does not allow interruption (D9). Translate (S1)
 * and Carry out (S4) both read it; each returns a new value.
 *
 * The history keeps what package 7 keeps: each interviewer output's text as submitted for
 * synthesis, marked cut when it was cut, and each participant turn's final text. A cut output's
 * text stays in the history, marked, and requests leave it out, as package 7's model history
 * drops speech the conversation cut. A commit spoken over the interviewer and ignored never enters
 * the history: no request carries it (D9).
 *
 * Piece: executions/cascade
 * Implements: X7, D9
 * Plan: ../../../../docs/plans/runtime-target-design.md#execution-rules
 */
import type { EndingOperation, Farewell } from "../contract/directives.ts";
import { defaultInterruption, type Interruption } from "../contract/interruption.ts";
import type { SpeechSource } from "../contract/moves.ts";
import type { OutputPlayback, OutputStage, PlaybackState } from "../contract/playback.ts";
import { PerformerTimer, type PerformerTimerValue } from "../contract/timers.ts";
import type { View } from "../contract/view.ts";
import { readHandle, storedHandle } from "./handle.ts";
import type { CascadeCommand, HistoryTurn } from "./messages.ts";

export type ModelProgress = "none" | "requested" | "streaming" | "completed";

export type Delivery = "pending" | "started" | "stopped";

/** The model's account of a response's tokens, as its driver reported it. */
export type ModelAccount = Readonly<{
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}>;

export type CascadeOutput = Readonly<{
  outputId: string;
  /** Whether it asks the model for its words; a sentence does not (D29). */
  replies: boolean;
  /** The model's account of its response, once it gave one (D29). */
  account: ModelAccount | null;
  step: string;
  /** The tools the view it started from offered (X4). */
  offered: readonly string[];
  stage: OutputStage;
  model: ModelProgress;
  /** Model text received and not yet sent to synthesis. */
  unsent: string;
  /** The model completed an output item since its last text: the next text starts a new one. */
  itemEnded: boolean;
  /** The text submitted for synthesis so far: the output's text. */
  submitted: string;
  delivery: Delivery;
  /** When the browser finishes playing it, once its end was delivered. */
  playbackEndsAt: number | null;
  /**
   * Cut by a move while its model response ran (D17): the response runs on to its end so that
   * its usage is reported (D29). `running` until the response ends or synthesis settles its
   * usage; `synthesis_settled` once synthesis settled first, so the model's usage settles when
   * the response ends; null when no response runs on.
   */
  keptResponse: "running" | "synthesis_settled" | null;
}>;

export type HistoryEntry = Readonly<{
  role: HistoryTurn["role"];
  text: string;
  outputId: string | null;
  cut: boolean;
}>;

/** What a procedure waits for: a condition on the state that an acknowledgement makes true. */
export type Wait = "answer" | "model_end" | "first_audio" | "delivery_end" | "input_settled";

export type ProcedureStep =
  | Readonly<{ kind: "send"; command: CascadeCommand }>
  | Readonly<{ kind: "await"; wait: Wait; timeoutMs: number | null }>;

/** A procedure as data: its steps, how far it got, and whether its wait's timeout is armed. */
export type Procedure = Readonly<{
  procedureId: string;
  outputId: string | null;
  steps: readonly ProcedureStep[];
  next: number;
  armed: boolean;
}>;

/** A procedure waiting for its turn: built when it starts, from what is current then (X5). */
export type Intent =
  | Readonly<{ kind: "speak"; source: SpeechSource }>
  | Readonly<{ kind: "closing"; farewell: Farewell; closingOutputId: string | null }>;

/** Ending's operations Carry out holds until the last answer's settlement has an outcome (R9). */
export type HeldOperation = Extract<EndingOperation, "discard_later_input" | "release_session">;

/** An Ending operation sent and waiting for the driver's answer. */
export type PendingOperation = Readonly<{
  directiveId: string;
  operation: EndingOperation;
  outputId: string | null;
}>;

export type CascadeState = Readonly<{
  /** Whether the participant may interrupt the interviewer, as the Run's Start set it (D9). */
  interruption: Interruption;
  sessionId: string | null;
  /** The view the model has: what the next request is built from (X1). */
  view: View | null;
  outputs: readonly CascadeOutput[];
  outputsCreated: number;
  history: readonly HistoryEntry[];
  /** Final participant text heard since the last commit. */
  heard: string;
  /**
   * After a restart: the commit that words heard before it and never settled took, as the handle
   * keeps it (R12); their text was lost with the Performer that heard them.
   */
  heardBefore: string | null;
  /**
   * The commit just made, until its text's own pass (R2): the handle keeps it until then, so it
   * changes in passes that write the Record anyway.
   */
  unfiled: string | null;
  commits: number;
  inputClosed: boolean;
  running: Procedure | null;
  queued: readonly Intent[];
  /** Who asked each finalization still unanswered, in order: a procedure, or an operation. */
  settles: readonly string[];
  /** Procedures whose finalization was answered. */
  settled: readonly string[];
  pending: readonly PendingOperation[];
  /**
   * Ending's discard and release, in the order Ending sent them, held while its settlement of
   * the last answer has no outcome: they go out once it has one, or once the Run has ended.
   */
  held: readonly HeldOperation[];
  /**
   * Ending's settlement of the last answer whose waits are on the clock (`lastAnswerTimer`), by
   * its directive id, until it has an outcome or the Run has ended.
   */
  lastAnswer: string | null;
  /** Ending asked to release while no session was connected: release the one that connects. */
  releaseOnConnect: boolean;
  /** Ending has sent its operations: the session closing no longer leaves usage unreported. */
  ending: boolean;
  /** Listening opportunities opened so far, which number the next one (D9). */
  opportunities: number;
  /**
   * A listening opportunity is open, or asked for, and no turn's end closed it yet: with
   * interruption allowed, one is kept open while live (D9).
   */
  listening: boolean;
  /**
   * The words heard since the last commit started while the interviewer spoke, and the Run does
   * not allow interruption: their commit is ignored (D9).
   */
  overInterviewer: boolean;
}>;

export const initialState: CascadeState = {
  interruption: defaultInterruption,
  sessionId: null,
  view: null,
  outputs: [],
  outputsCreated: 0,
  history: [],
  heard: "",
  heardBefore: null,
  unfiled: null,
  commits: 0,
  inputClosed: false,
  running: null,
  queued: [],
  settles: [],
  settled: [],
  pending: [],
  held: [],
  lastAnswer: null,
  releaseOnConnect: false,
  ending: false,
  opportunities: 0,
  listening: false,
  overInterviewer: false,
};

/**
 * A fresh Performer's state after a restart: what the stored handle keeps. Its session was lost
 * with the Runtime, so no word heard before the restart can still be settled.
 */
export function restoredState(interruption: Interruption, stored: string | null): CascadeState {
  const kept = readHandle(stored);

  return {
    ...initialState,
    interruption,
    sessionId: kept?.sessionId ?? null,
    heardBefore: kept?.heardCommit ?? null,
  };
}

/** The execution handle as the state now holds it: null until the session connected (R12). */
export function handleOf(state: CascadeState): string | null {
  return state.sessionId === null ? null : sessionHandle(state, state.sessionId);
}

/** The execution handle for this session, with what the state now holds of it (R12). */
export function sessionHandle(state: CascadeState, sessionId: string): string {
  return storedHandle({ sessionId, heardCommit: state.unfiled ?? heardCommit(state) });
}

/** The commit the words heard since the last one take: its id from the counter. */
export function nextCommitId(state: CascadeState): string {
  return `commit-${String(state.commits + 1)}`;
}

/** No recognized text since the last commit, nor words heard before a restart and unsettled. */
export function unheard(state: CascadeState): boolean {
  return state.heard.trim() === "" && state.heardBefore === null;
}

/** The commit that holds the words heard and not yet committed; null while none were heard. */
export function heardCommit(state: CascadeState): string | null {
  if (state.heardBefore !== null) return state.heardBefore;

  return unheard(state) ? null : nextCommitId(state);
}

export function playbackOf(state: CascadeState): PlaybackState {
  const outputs: OutputPlayback[] = state.outputs.map(({ outputId, step, offered, stage }) => ({
    outputId,
    step,
    offered,
    stage,
  }));

  return { outputs, audioPlaying: state.outputs.some(isAudible) };
}

/** Its audio reached the browser and has neither finished playing nor been cut. */
export function isAudible(output: CascadeOutput): boolean {
  return output.delivery !== "pending" && output.stage !== "played" && output.stage !== "cut";
}

/**
 * The interviewer speaks with this output (D9): the model is producing its words, or its audio
 * reached the browser and has neither finished playing nor been cut.
 */
export function speaking(output: CascadeOutput): boolean {
  if (output.stage === "cut" || output.stage === "played") return false;

  return isAudible(output) || output.model === "requested" || output.model === "streaming";
}

export function outputOf(state: CascadeState, outputId: string): CascadeOutput | null {
  return state.outputs.find((output) => output.outputId === outputId) ?? null;
}

export function withOutput(
  state: CascadeState,
  outputId: string,
  change: (output: CascadeOutput) => CascadeOutput,
): CascadeState {
  return {
    ...state,
    outputs: state.outputs.map((output) =>
      output.outputId === outputId ? change(output) : output,
    ),
  };
}

export function currentStep(state: CascadeState): string {
  return state.view?.stepLabel ?? "none";
}

/** The history a request carries: every turn not cut, as text. */
export function requestHistory(state: CascadeState): readonly HistoryTurn[] {
  return state.history.filter((entry) => !entry.cut).map(({ role, text }) => ({ role, text }));
}

/** A procedure's wait, bounded on the clock (X8, D26). */
export function waitTimer(procedureId: string, wait: Wait): PerformerTimerValue {
  return { id: `wait:${procedureId}`, body: PerformerTimer.cases.Wait.make({ procedureId, wait }) };
}

/**
 * What bounds Ending's settlement of the last answer, as package 7's Runtime bounds its final
 * input (`worker/runtime/conversationEnd.ts`): `last_answer_quiet` while no words of an answer
 * were heard, its expiry settling that nothing was left to settle; `last_answer` while words
 * were heard and not yet settled, its expiry failing the settlement, timed out.
 */
export type LastAnswerWait = "last_answer_quiet" | "last_answer";

/** A wait on Ending's settlement of the last answer, named by its directive (X8, D26). */
export function lastAnswerTimer(directiveId: string, wait: LastAnswerWait): PerformerTimerValue {
  return {
    id: `${wait}:${directiveId}`,
    body: PerformerTimer.cases.Wait.make({ procedureId: directiveId, wait }),
  };
}

/** An output's end of playback in the browser: not a wait, its expiry is the output played. */
export function playbackEndTimer(outputId: string): PerformerTimerValue {
  return { id: `playback:${outputId}`, body: PerformerTimer.cases.PlaybackEnd.make({ outputId }) };
}
