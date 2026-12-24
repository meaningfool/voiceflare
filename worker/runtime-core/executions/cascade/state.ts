/**
 * The Cascade Performer's state, in memory only: the view the Design wants; every output,
 * from when Carry out asked for it, with what it is (a reply or the farewell), how far it got, its
 * whole text once known, when its audio starts playing and the words of its speech with when each
 * plays; the conversation the model reads, and where the active step's part of it starts, which is
 * all the decision model reads; whether the recognition stream hears the participant,
 * and, when the Run does not allow interruption, whether the input gate's cushion after the
 * agent's last output passed; the participant's speech heard and not yet committed, and the
 * commits, each with the step current then and whether it was spoken over the agent; the
 * procedure running and those waiting; the observation awaited, if any, and the one whose wait is
 * on the clock; Ending's operations waiting for their answer; how replies start; and what
 * follows for the handle and Ending.
 *
 * Cascade keeps the conversation itself: no provider stores it. An output's words join it once
 * it played to its end, or, cut, the words heard by then.
 *
 * Piece: executions/cascade
 * Implements: none
 */
import type { EndingOperation, Farewell } from "../contract/directives.ts";
import type { Interruption } from "../contract/interruption.ts";
import type { ReplyMode } from "../contract/performer.ts";
import type { OutputPlayback, OutputStage, PlaybackState } from "../contract/playback.ts";
import { PerformerTimer, type PerformerTimerValue } from "../contract/timers.ts";
import type { View } from "../contract/view.ts";
import { readHandle, storedHandle } from "./handle.ts";
import type { CascadeTurn, SpokenWord } from "./messages.ts";

/** A Run's settings as the Performer reads them: whether the participant may interrupt. */
export type CascadeSettings = Readonly<{ interruption: Interruption }>;

export type CascadeOutput = Readonly<{
  outputId: string;
  step: string;
  /** The tools the reply's request offered; none for the farewell. */
  offered: readonly string[];
  stage: OutputStage;
  /** A reply the model writes, or the farewell said word for word. */
  kind: "reply" | "farewell";
  /** Its whole text: the farewell's from the start, a reply's once the model completed it. */
  text: string | null;
  /** When its audio starts playing, by the playhead; null before its first frame. */
  startsAt: number | null;
  /** The words of its speech, timed from its audio's start, in order. */
  words: readonly SpokenWord[];
  /** Its speech is complete. */
  spoken: boolean;
  /** When its audio ends playing, by the playhead, once its speech completed with audio. */
  playbackEndsAt: number | null;
  /** Its end was sent to the page, and its `PlaybackEnd` timer set when it has audio. */
  timed: boolean;
  /** The procedure that asked for it. */
  requestedBy: string;
}>;

type Commit = Readonly<{ commitId: string; step: string; ignored: boolean }>;

/** Speech heard and not yet taken as a turn: its commit's place. */
type Heard = Readonly<{ commitId: string; ignored: boolean }>;

export type Intent =
  | Readonly<{ kind: "reply" }>
  | Readonly<{ kind: "closing"; farewell: Farewell }>;

/**
 * A procedure as data: a reply or the closing. It waits until nothing is left to hear, asks for
 * its output, then waits until the output starts, bounded by a `Wait`.
 */
export type Procedure = Readonly<{
  procedureId: string;
  intent: Intent;
  stage: "idle_wait" | "started_wait";
  armed: boolean;
}>;

export type PendingOperation = Readonly<{
  directiveId: string;
  operation: EndingOperation;
  outputId: string | null;
}>;

/** The observation the Run awaits: its id, and the names of the questions it asked. */
type AwaitedObservation = Readonly<{ observationId: string; questions: readonly string[] }>;

export type CascadeState = Readonly<{
  settings: CascadeSettings;
  /** How replies start: automatic, at a counted turn's end, or gated, only when the Design asks. */
  replies: ReplyMode;
  sessionId: string | null;
  view: View | null;
  wentLive: boolean;
  outputs: readonly CascadeOutput[];
  /** The conversation the model reads, in order. */
  history: readonly CascadeTurn[];
  /**
   * Where the active step's conversation starts in `history`, the conversation the decision model
   * reads: its length when the view's step last changed, so the call's start on the first step.
   */
  stepFrom: number;
  /** A recognition stream hears the participant. */
  listening: boolean;
  /**
   * Not allowed: the cushion after the agent's last output passed (`GateOpen`), so the
   * participant may be heard again once nothing else is in flight. Open until an output starts.
   */
  gateOpen: boolean;
  /** Not allowed: the `GateOpen` timer is set. */
  gateTimed: boolean;
  /** The output the gate last closed for, which its timer is named for. */
  gateOutputId: string | null;
  commits: readonly Commit[];
  /** How many commits were named: the next is `input-<n + 1>`. */
  inputs: number;
  heard: Heard | null;
  inputClosed: boolean;
  /** Ending's settlement closed input: later speech is not the last answer. */
  endingClosedInput: boolean;
  running: Procedure | null;
  queued: readonly Intent[];
  procedures: number;
  closingOutputId: string | null;
  pending: readonly PendingOperation[];
  /**
   * Ending's release, held while the finalization that settles the last answer is awaited: closing
   * the recognition stream would lose it. It goes once that settlement has an outcome, its wait's
   * expiry included (`lastAnswerTimer`), or once the Run has ended.
   */
  heldRelease: Readonly<{ releaseId: string; settleId: string }> | null;
  /** The observation awaited; null once answered, failed, cancelled or expired. */
  observation: AwaitedObservation | null;
  /** The observation whose `Wait` is on the clock, until Carry out clears it or it expires. */
  observationTimed: string | null;
  ending: boolean;
}>;

export function initialState(settings: CascadeSettings, replies: ReplyMode): CascadeState {
  return {
    settings,
    replies,
    sessionId: null,
    view: null,
    wentLive: false,
    outputs: [],
    history: [],
    stepFrom: 0,
    listening: false,
    gateOpen: true,
    gateTimed: false,
    gateOutputId: null,
    commits: [],
    inputs: 0,
    heard: null,
    inputClosed: false,
    endingClosedInput: false,
    running: null,
    queued: [],
    procedures: 0,
    closingOutputId: null,
    pending: [],
    heldRelease: null,
    observation: null,
    observationTimed: null,
    ending: false,
  };
}

/** The commit a fresh Performer gives speech the handle says was heard before the restart. */
const restoredCommit = "restored-input";

/**
 * A fresh Performer's state after a restart: what the stored handle keeps. The providers'
 * streams died with the object, so nothing they would send can arrive.
 */
export function restoredState(settings: CascadeSettings, stored: string | null): CascadeState {
  const kept = readHandle(stored);
  const buffered = kept?.inputBuffered === true;

  return {
    // A restarted Run only ends: its fresh Performer starts no reply of its own.
    ...initialState(settings, "gated"),
    sessionId: kept?.sessionId ?? null,
    heard: buffered ? { commitId: kept.awaitedCommit ?? restoredCommit, ignored: false } : null,
  };
}

/** The execution handle as the state now holds it: null until the session is ready. */
export function handleOf(state: CascadeState): string | null {
  return state.sessionId === null ? null : sessionHandle(state, state.sessionId);
}

export function sessionHandle(state: CascadeState, sessionId: string): string {
  return storedHandle({
    sessionId,
    inputBuffered: state.heard !== null,
    awaitedCommit: state.heard?.commitId ?? null,
  });
}

/** Whether an output is still to be heard: neither played nor cut. */
export function inFlight(output: CascadeOutput): boolean {
  return output.stage !== "played" && output.stage !== "cut";
}

/** Whether an output's audio plays at the page: it has audio, neither played nor cut. */
export function playing(output: CascadeOutput): boolean {
  return output.startsAt !== null && inFlight(output);
}

export function playbackOf(state: CascadeState): PlaybackState {
  const outputs: OutputPlayback[] = state.outputs.map(({ outputId, step, offered, stage }) => ({
    outputId,
    step,
    offered,
    stage,
  }));

  return { outputs, audioPlaying: state.outputs.some(playing) };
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

/**
 * The words of an output heard by `at`, by its playhead: each word of its speech counts once its
 * middle has played. An output whose speech gave no timestamps keeps its whole text once its audio
 * started; one whose audio never started was not heard.
 */
export function heardText(output: CascadeOutput, at: number): string {
  if (output.startsAt === null) return "";

  if (output.words.length === 0) return output.text ?? "";
  const playedMs = Math.max(0, at - output.startsAt);

  return output.words
    .filter((word) => (word.startMs + word.endMs) / 2 <= playedMs)
    .map((word) => word.text)
    .join(" ");
}

/** The conversation with a turn of the agent's or the participant's, when it holds words. */
export function withTurn(
  history: readonly CascadeTurn[],
  turn: CascadeTurn,
): readonly CascadeTurn[] {
  return turn.text.trim() === "" ? history : [...history, turn];
}

/** A procedure's wait, bounded on the clock. */
export function waitTimer(procedureId: string): PerformerTimerValue {
  return {
    id: `wait:${procedureId}`,
    body: PerformerTimer.cases.Wait.make({ procedureId, wait: "started" }),
  };
}

/** What a held release's `Wait` waits for: the finalization that settles the last answer. */
export const lastAnswerWait = "last_answer";

/**
 * The wait for the finalization that settles the last answer, named by the settlement's directive
 * and bounded on the clock as a procedure's wait is: its expiry is that settlement's
 * failure, timed out.
 */
export function lastAnswerTimer(directiveId: string): PerformerTimerValue {
  return {
    id: `wait:${directiveId}`,
    body: PerformerTimer.cases.Wait.make({ procedureId: directiveId, wait: lastAnswerWait }),
  };
}

/** What an observation's `Wait` waits for: its answers. */
export const observationWait = "observation";

/**
 * The bound on an observation, on the clock as a procedure's wait is, named by its id: its expiry
 * is a provider failure, and Carry out clears it on every way the observation stops being awaited.
 */
export function observationTimer(observationId: string): PerformerTimerValue {
  return {
    id: `observe:${observationId}`,
    body: PerformerTimer.cases.Wait.make({ procedureId: observationId, wait: observationWait }),
  };
}

/** The timer whose expiry is an output played, by the playhead. */
export function playbackTimer(outputId: string): PerformerTimerValue {
  return {
    id: `playback:${outputId}`,
    body: PerformerTimer.cases.PlaybackEnd.make({ outputId }),
  };
}

/** The timer whose expiry opens the input gate again, a cushion after the output played. */
export function gateTimer(outputId: string): PerformerTimerValue {
  return {
    id: `gate:${outputId}`,
    body: PerformerTimer.cases.GateOpen.make({ outputId }),
  };
}
