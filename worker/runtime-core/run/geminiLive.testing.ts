/**
 * Test support: Runs on the Gemini Live execution through the simulated host, with a fake Gemini
 * Live driver that answers the Performer's commands as the real driver and Gemini's session do
 * together: it opens a model turn for each user turn of text it is sent, streams the turn's
 * transcript and audio, plays an opened turn's audio on the page's playhead, ends the turn, answers
 * every Ending operation at once, and closes on the release. Ending's operations are the driver's
 * own work, so it answers them even once Gemini's session is lost, as the real driver does. A turn
 * can call a tool only when the session had its tools as the turn started, as Gemini's does. It
 * also does what Gemini does on its own: start a reply at the end of a participant's turn, hear
 * speech, interrupt its own reply when its session interrupts, call a tool, and lose its session.
 * Its faults (`GeminiFaults`) make Gemini misbehave as it can: start a reply it was asked for late,
 * refuse the tools by closing its session, stream a turn's words without its audio, and lose its
 * session with any of the codes the driver reports. As a witness it keeps every model turn,
 * whether its session interrupts, when the participant spoke and whether a turn was open then.
 * Inputs are the Runtime's own samples, whose wording no model receives, or placeholders.
 *
 * Piece: run (test support)
 * Implements: none
 */
import type { DesignInput } from "../catalog.ts";
import type { Design } from "../designs/api/design.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import type { GeminiLiveCommand, GeminiLiveRaw } from "../executions/geminiLive/messages.ts";
import { geminiLiveExecution } from "../executions/geminiLive/performer.ts";
import { simulate, type Simulation } from "./simulation.testing.ts";

export type GeminiSimulation = Simulation<GeminiLiveRaw, GeminiLiveCommand>;

export function onGeminiLive<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  input: DesignInput,
  interruption: Interruption = "not_allowed",
  silenceLimitMs: number | null = null,
): GeminiSimulation {
  const execution = geminiLiveExecution({ interruption });

  return simulate({ design, execution, input, silenceLimitMs, now: 0 });
}

/** One model turn as the fake Gemini says it went. */
type FakeTurn = {
  readonly turn: number;
  /** Whether a user turn of text asked for it: a reply Gemini did not start on its own. */
  readonly requested: boolean;
  /** Whether the session had its tools when it started: only then can it call one. */
  readonly tools: boolean;
  generating: boolean;
  /** The output the page plays it as; null while Carry out has not opened it. */
  opened: string | null;
  cancelled: boolean;
  words: string[];
  audioMs: number;
  /** When its audio ends playing on the page, once it has some. */
  endsAt: number | null;
  /** Whether Gemini cut it on its own. */
  interrupted: boolean;
};

/** How long each produced fragment of a reply lasts. */
const fragmentMs = 1_000;

/** How Gemini misbehaves, all along a Run. */
export type GeminiFaults = Readonly<{
  /** How long after a user turn of text reaches it Gemini starts the turn that answers it. */
  replyDelayMs: number;
  /** Whether Gemini closes its session when it is given the tools, as on a setup it refuses. */
  refusesTools: boolean;
  /** Whether a turn's audio reaches the page; without it, Gemini streams the turn's words alone. */
  audio: boolean;
  /** The code the driver reports when Gemini's session ends without the Run asking. */
  lostWith: string;
}>;

/** Gemini as it behaves when nothing goes wrong. */
const steadyGemini: GeminiFaults = {
  replyDelayMs: 0,
  refusesTools: false,
  audio: true,
  lostWith: "gemini_closed_1011",
};

export interface GeminiFake {
  /** Answers every command sent since it last answered. */
  answer(): void;
  /** The session became ready: setup completed and the page attached. */
  ready(): void;
  /** Gemini starts the turn it owes, a user turn's or one of its own, if none is open. */
  startTurn(own: boolean): FakeTurn | null;
  /** The open turn gets words and a second of audio. */
  produce(words?: string): void;
  /** The open turn ends. */
  finish(): void;
  /** The open turn calls a tool, if it has any; returns the call's id. */
  call(name: string): string | null;
  /**
   * The participant starts speaking. Gemini hears it only while the page's audio reaches it; under
   * `NO_INTERRUPTION` it discards speech during its own turn, unless `leak` has it report it.
   * With `START_OF_ACTIVITY_INTERRUPTS` it interrupts the turn open.
   */
  speak(leak?: boolean): boolean;
  /** Gemini takes the participant's turn as ended, with its words, or none when null. */
  endSpeech(words: string | null): void;
  /** Gemini's session ends without the Run asking. */
  lose(): void;
  /** The commands sent so far were lost with the Runtime: none is answered. */
  forget(): void;
  /** Gemini's turns, in order. */
  turns(): readonly FakeTurn[];
  open(): FakeTurn | null;
  /** Whether the session interrupts a reply when it hears speech. */
  interrupts(): boolean;
  listening(): boolean;
  closed(): boolean;
  /** Tool calls not yet answered. */
  unanswered(): readonly string[];
  /** Calls answered, in order, by command index. */
  answers(): readonly Readonly<{ callId: string; index: number }>[];
  speaking(): boolean;
}

export function fakeGemini(
  sim: GeminiSimulation,
  interruption: Interruption,
  faults: GeminiFaults = steadyGemini,
): GeminiFake {
  let answeredUpTo = 0;
  /** When each user turn of text Gemini still owes a turn for reached it, in order. */
  const owed: number[] = [];
  let listening = false;
  let hasTools = false;
  let closed = false;
  let isReady = false;
  let speechHeard = false;
  let calls = 0;
  let playhead = 0;
  const turns: FakeTurn[] = [];
  const unanswered = new Set<string>();
  const answers: { callId: string; index: number }[] = [];

  const feed = (...raws: readonly GeminiLiveRaw[]) => {
    if (closed) return;
    sim.raw(...raws);
  };

  const open = () => turns.find((turn) => turn.generating) ?? null;

  /** Gemini's session ends without the Run asking. */
  const lose = (code: string) => {
    if (closed) return;
    feed({ type: "session.lost", code });
    closed = true;
  };

  const turnOf = (number: number) => turns.find((turn) => turn.turn === number) ?? null;

  const finishTurn = (turn: FakeTurn) => {
    turn.generating = false;
    feed({
      type: "model.turn_complete",
      turn: turn.turn,
      audioMs: turn.audioMs,
      playbackEndsAt: turn.opened !== null && !turn.cancelled ? turn.endsAt : null,
      usage: { status: "valid", observations: [] },
      outputTokens: 1,
    });
  };

  const answerOne = (command: GeminiLiveCommand, index: number) => {
    switch (command.op) {
      case "setup":
        return;
      case "listen":
        listening = command.on;

        return;
      case "prompt": {
        // A user turn cuts the turn open, then Gemini answers it.
        const current = open();

        if (current !== null) {
          current.interrupted = true;
          feed({ type: "model.interrupted", turn: current.turn, at: sim.now() });
          finishTurn(current);
        }

        owed.push(sim.now());

        return;
      }

      case "tools_on":
        // Gemini closes its session on a setup it refuses, with 1007.
        if (faults.refusesTools) return lose("gemini_closed_1007");
        hasTools = true;

        return;
      case "tools_off":
        hasTools = false;

        return;
      case "tool_answer":
        unanswered.delete(command.callId);
        answers.push({ callId: command.callId, index });

        return;
      case "open_output": {
        const turn = turnOf(command.turn);

        if (turn !== null) turn.opened = command.outputId;

        return;
      }

      case "end_output":
        return;
      case "cancel_output": {
        const turn = turns.find((candidate) => candidate.opened === command.outputId);

        if (turn !== undefined) {
          turn.cancelled = true;
          playhead = Math.min(playhead, sim.now());
        }

        return;
      }

      case "ending":
        if (command.operation === "release_session") listening = false;
        // The driver's own work: answered even once Gemini's session is lost.
        sim.raw({ type: "ending.answered", directiveId: command.directiveId });

        if (command.operation === "release_session") closed = true;
    }
  };

  return {
    answer() {
      for (let round = 0; round < 32; round += 1) {
        const commands = sim.commands();

        if (answeredUpTo >= commands.length) return;
        const index = answeredUpTo;
        const command = commands[index];
        answeredUpTo += 1;

        if (command !== undefined) answerOne(command, index);
      }
    },
    ready() {
      if (isReady || closed) return;
      isReady = true;
      feed({ type: "session.ready", sessionId: "gemini-session-1" });
    },
    startTurn(own) {
      const asked = owed[0];
      const due = asked !== undefined && asked + faults.replyDelayMs <= sim.now();

      if (closed || open() !== null || (!own && !due)) return null;
      const requested = !own && due;

      if (requested) owed.shift();
      const turn: FakeTurn = {
        turn: turns.length + 1,
        requested,
        tools: hasTools,
        generating: true,
        opened: null,
        cancelled: false,
        words: [],
        audioMs: 0,
        endsAt: null,
        interrupted: false,
      };
      turns.push(turn);
      feed({ type: "model.turn", turn: turn.turn });

      return turn;
    },
    produce(words = "<words>") {
      const turn = open();

      if (turn === null || closed) return;
      const text = turn.words.length === 0 ? words : ` ${words}`;
      turn.words.push(words);
      feed({ type: "model.transcript", turn: turn.turn, text, audioMs: turn.audioMs });
      if (!faults.audio) return;
      turn.audioMs += fragmentMs;

      if (turn.opened === null || turn.cancelled) return;
      const startsAt = Math.max(playhead, sim.now());

      if (turn.endsAt === null) feed({ type: "model.audio", turn: turn.turn, startsAt });
      playhead = startsAt + fragmentMs;
      turn.endsAt = playhead;
    },
    finish() {
      const turn = open();

      if (turn !== null && !closed) finishTurn(turn);
    },
    call(name) {
      const turn = open();

      if (turn === null || closed || !turn.tools) return null;
      calls += 1;
      const callId = `call-${String(calls)}`;
      unanswered.add(callId);
      feed({ type: "model.tool_call", turn: turn.turn, callId, name });

      return callId;
    },
    speak(leak = false) {
      if (closed || !listening || speechHeard) return false;
      const turn = open();

      if (turn !== null && interruption === "not_allowed" && !leak) return false;
      speechHeard = true;
      feed({ type: "input.started" });

      if (turn !== null && interruption === "allowed" && open() === turn) {
        turn.interrupted = true;
        feed({ type: "model.interrupted", turn: turn.turn, at: sim.now() });
        finishTurn(turn);
      }

      return true;
    },
    endSpeech(words) {
      if (closed || !speechHeard) return;
      speechHeard = false;
      feed({ type: "input.ended" });

      if (words !== null) feed({ type: "input.transcript", text: words });
    },
    lose() {
      lose(faults.lostWith);
    },
    forget() {
      answeredUpTo = sim.commands().length;
      closed = true;
    },
    turns: () => turns,
    open,
    interrupts: () => interruption === "allowed",
    listening: () => listening,
    closed: () => closed,
    unanswered: () => [...unanswered],
    answers: () => answers,
    speaking: () => speechHeard,
  };
}

/** The session is ready, browser audio is ready, and Gemini answers: the Run goes live. */
export function goLiveOnGemini(sim: GeminiSimulation, gemini: GeminiFake): void {
  gemini.answer();
  gemini.ready();
  sim.send({ source: "browser", kind: "browser_audio_ready" });
  gemini.answer();
}

/** A command as a short label: easier to read than whole commands. */
export function geminiLabel(command: GeminiLiveCommand): string {
  switch (command.op) {
    case "setup":
      return "setup";
    case "listen":
      return command.on ? "listen" : "stop listening";
    case "prompt":
      return `prompt ${command.purpose}: ${command.text}`;
    case "tools_on":
      return `tools on: ${command.tools.map(({ name }) => name).join(", ")}`;
    case "tools_off":
      return "tools off";
    case "tool_answer":
      return `answer ${command.callId}`;
    case "open_output":
      return `open ${command.outputId} as turn ${String(command.turn)}`;
    case "end_output":
      return `end ${command.outputId}`;
    case "cancel_output":
      return `cancel ${command.outputId}`;
    case "ending":
      return `ending ${command.operation}${command.outputId === null ? "" : ` ${command.outputId}`}`;
  }
}
