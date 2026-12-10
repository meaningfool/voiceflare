/**
 * The Gemini Live Performer's state, in memory only (R12): the view the Design wants and whether
 * the session was set up with it; every output, from when Carry out asked for it, or, for a reply
 * Gemini started on its own, from its model turn, with the turn it is, how far it got, where its
 * audio plays and its transcript deltas with where each sits in the audio; the participant's
 * speech heard and not yet committed and the commits, each with the step current then and whether
 * it was spoken over the agent (D9); the procedure running and those waiting; Ending's operations
 * waiting for their answer; and what follows for the handle and Ending.
 *
 * Gemini keeps the conversation: the Performer keeps no history.
 *
 * Piece: executions/geminiLive
 * Implements: R12, X7, D9
 */
import type { EndingOperation, Farewell } from "../contract/directives.ts";
import type { Interruption } from "../contract/interruption.ts";
import type { OutputPlayback, OutputStage, PlaybackState } from "../contract/playback.ts";
import { PerformerTimer, type PerformerTimerValue } from "../contract/timers.ts";
import type { View } from "../contract/view.ts";
import { readHandle, storedHandle } from "./handle.ts";

/** A Run's settings as the Performer reads them: whether the participant may interrupt (D9). */
export type GeminiLiveSettings = Readonly<{ interruption: Interruption }>;

/** A transcript delta of a reply, after `audioMs` of its audio. */
type Delta = Readonly<{ audioMs: number; text: string }>;

export type GeminiOutput = Readonly<{
  outputId: string;
  /** Gemini's model turn, as the driver numbers them; null while the reply is only asked for. */
  turn: number | null;
  step: string;
  /** The tools Gemini's session had when its turn started; none while it is only asked for. */
  offered: readonly string[];
  stage: OutputStage;
  /** Gemini's turn is open: started, and no `turnComplete` yet. */
  generating: boolean;
  /** The page plays the turn's audio as this output (`open_output`). */
  opened: boolean;
  /** When its audio starts playing, by the playhead; null before its first frame. */
  startsAt: number | null;
  /** How much audio it had, once its turn ended; until then, where its last delta sat. */
  audioMs: number;
  /** When its audio ends playing, by the playhead, once its turn ended with audio. */
  playbackEndsAt: number | null;
  /** Its `PlaybackEnd` timer is set. */
  timed: boolean;
  deltas: readonly Delta[];
  /** The procedure that asked for it, or null for a reply Gemini started on its own. */
  requestedBy: string | null;
}>;

type Commit = Readonly<{ commitId: string; step: string; ignored: boolean }>;

/** Speech Gemini heard start and has not taken as ended: its commit's place, and its words. */
type Heard = Readonly<{ commitId: string; ignored: boolean; text: string | null }>;

export type Intent =
  | Readonly<{ kind: "reply" }>
  | Readonly<{ kind: "closing"; farewell: Farewell }>;

/**
 * A procedure as data: a reply or the closing. It waits until nothing is left to hear, asks
 * Gemini, then waits until Gemini starts its output, bounded by a `Wait` (X8).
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

export type GeminiLiveState = Readonly<{
  settings: GeminiLiveSettings;
  sessionId: string | null;
  view: View | null;
  /** The setup was sent with the first view (E0). */
  setUp: boolean;
  /**
   * The opening is over, so Gemini may have its tools: Gemini's first turn ended or was cut, or the
   * participant spoke, other than over the agent in a Run that does not allow it (#114).
   */
  openingOver: boolean;
  /** The tools Gemini's session has: none until the opening is over, and none once closing. */
  offered: readonly string[];
  outputs: readonly GeminiOutput[];
  commits: readonly Commit[];
  /** How many commits were named: the next is `input-<n + 1>`. */
  inputs: number;
  heard: Heard | null;
  /** The commit whose words Gemini has not sent yet. */
  awaitingText: string | null;
  /** The participant's audio goes to Gemini. */
  listening: boolean;
  inputClosed: boolean;
  /** Ending's settlement closed input: later speech is not the last answer. */
  endingClosedInput: boolean;
  wentLive: boolean;
  /** A counted turn ended while live: Gemini starts the reply on its own (X1). */
  expectingAutomatic: boolean;
  /** An ignored commit was made: Gemini's reply to it is never heard (D9). */
  ignoringReply: boolean;
  running: Procedure | null;
  queued: readonly Intent[];
  procedures: number;
  closingOutputId: string | null;
  pending: readonly PendingOperation[];
  ending: boolean;
}>;

export function initialState(settings: GeminiLiveSettings): GeminiLiveState {
  return {
    settings,
    sessionId: null,
    view: null,
    setUp: false,
    openingOver: false,
    offered: [],
    outputs: [],
    commits: [],
    inputs: 0,
    heard: null,
    awaitingText: null,
    listening: false,
    inputClosed: false,
    endingClosedInput: false,
    wentLive: false,
    expectingAutomatic: false,
    ignoringReply: false,
    running: null,
    queued: [],
    procedures: 0,
    closingOutputId: null,
    pending: [],
    ending: false,
  };
}

/** The commit a fresh Performer gives speech the handle says was heard before the restart. */
const restoredCommit = "restored-input";

/**
 * A fresh Performer's state after a restart: what the stored handle keeps. Gemini's session died
 * with the object, so nothing it would send can arrive.
 */
export function restoredState(
  settings: GeminiLiveSettings,
  stored: string | null,
): GeminiLiveState {
  const kept = readHandle(stored);
  const buffered = kept?.inputBuffered === true;

  return {
    ...initialState(settings),
    sessionId: kept?.sessionId ?? null,
    heard: buffered
      ? { commitId: kept.awaitedCommit ?? restoredCommit, ignored: false, text: null }
      : null,
    awaitingText: buffered ? null : (kept?.awaitedCommit ?? null),
  };
}

/** The execution handle as the state now holds it: null until the session is ready (R12). */
export function handleOf(state: GeminiLiveState): string | null {
  return state.sessionId === null ? null : sessionHandle(state, state.sessionId);
}

export function sessionHandle(state: GeminiLiveState, sessionId: string): string {
  return storedHandle({
    sessionId,
    inputBuffered: state.heard !== null,
    awaitedCommit: state.heard?.commitId ?? state.awaitingText,
  });
}

/** Whether an output's audio plays at the page: opened, with audio, neither played nor cut. */
export function playing(output: GeminiOutput): boolean {
  return output.opened && output.startsAt !== null && inFlight(output);
}

export function playbackOf(state: GeminiLiveState): PlaybackState {
  const outputs: OutputPlayback[] = state.outputs.map(({ outputId, step, offered, stage }) => ({
    outputId,
    step,
    offered,
    stage,
  }));

  return { outputs, audioPlaying: state.outputs.some(playing) };
}

export function outputOf(state: GeminiLiveState, outputId: string): GeminiOutput | null {
  return state.outputs.find((output) => output.outputId === outputId) ?? null;
}

export function outputOfTurn(state: GeminiLiveState, turn: number): GeminiOutput | null {
  return state.outputs.find((output) => output.turn === turn) ?? null;
}

export function withOutput(
  state: GeminiLiveState,
  outputId: string,
  change: (output: GeminiOutput) => GeminiOutput,
): GeminiLiveState {
  return {
    ...state,
    outputs: state.outputs.map((output) =>
      output.outputId === outputId ? change(output) : output,
    ),
  };
}

export function currentStep(state: GeminiLiveState): string {
  return state.view?.stepLabel ?? "none";
}

/** Whether an output is still to be heard: neither played nor cut. */
export function inFlight(output: GeminiOutput): boolean {
  return output.stage !== "played" && output.stage !== "cut";
}

/**
 * The agent speaks with this output (D9): Gemini's turn is open, and it was not cut. Gemini ends
 * its turn as its reply finishes playing at real time (#86), and under `NO_INTERRUPTION` discards
 * the speech it hears during its turn: speech it reports while its turn is open was spoken over
 * the agent; once its turn closed, Gemini takes speech as the next turn.
 */
export function speaking(output: GeminiOutput): boolean {
  return inFlight(output) && output.generating;
}

/**
 * The words of an output heard by `at`, by its playhead: each delta's words spread evenly over the
 * audio up to the next delta, or up to the end of the audio for the last; a delta whose span is
 * unknown yet is taken to last a second, as Gemini sends one about every second of audio (#86).
 */
export function heardText(output: GeminiOutput, at: number): string {
  if (output.startsAt === null) return "";
  const playedMs = Math.max(0, at - output.startsAt);
  const words: string[] = [];

  for (const [index, delta] of output.deltas.entries()) {
    const next = output.deltas[index + 1]?.audioMs;

    const end =
      next ??
      (output.playbackEndsAt === null
        ? delta.audioMs + nominalDeltaMs
        : Math.max(output.audioMs, delta.audioMs));

    const parts = delta.text.split(/(\s+)/u).filter((part) => part !== "");
    const spoken = parts.filter((part) => part.trim() !== "");
    const span = Math.max(1, end - delta.audioMs);
    let seen = 0;

    for (const part of parts) {
      if (part.trim() === "") {
        words.push(part);
        continue;
      }

      // A word counts once half of its share of the delta's span has played.
      const middle = delta.audioMs + ((seen + 0.5) / spoken.length) * span;

      if (middle > playedMs) return words.join("").trimEnd();
      words.push(part);
      seen += 1;
    }
  }

  return words.join("").trimEnd();
}

const nominalDeltaMs = 1_000;

export function transcriptOf(output: GeminiOutput): string {
  return output.deltas.map((delta) => delta.text).join("");
}

/** A procedure's wait, bounded on the clock (X8, D26). */
export function waitTimer(procedureId: string): PerformerTimerValue {
  return {
    id: `wait:${procedureId}`,
    body: PerformerTimer.cases.Wait.make({ procedureId, wait: "started" }),
  };
}

/** The timer whose expiry is an output played, by the playhead. */
export function playbackTimer(outputId: string): PerformerTimerValue {
  return {
    id: `playback:${outputId}`,
    body: PerformerTimer.cases.PlaybackEnd.make({ outputId }),
  };
}
