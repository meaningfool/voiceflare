/**
 * Test support: Runs on the Cascade execution through the simulated host, with a fake Cascade
 * driver that answers the Performer's commands as the real driver and its providers do together:
 * a recognition stream that hears the participant only while one is open, a model that answers
 * each reply asked for, and speech that plays each output's words, a word every 250 ms, on the
 * page's playhead, with their timestamps. It answers every Ending operation, settling the last
 * answer with the words the recognition stream heard and not yet ended, and closes on the
 * release. As a witness it keeps every reply's request, every output it spoke and whether it was
 * cancelled, and how many recognition streams opened. Inputs are the Runtime's own samples, whose
 * wording no model receives, or placeholders.
 *
 * Piece: run (test support)
 * Implements: none
 */
import type { DesignInput } from "../catalog.ts";
import type { Design } from "../designs/api/design.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import type {
  CascadeCommand,
  CascadeRaw,
  ReplyRequest,
  SpokenWord,
} from "../executions/cascade/messages.ts";
import { cascadeExecution } from "../executions/cascade/performer.ts";
import { simulate, type Simulation } from "./simulation.testing.ts";

export type CascadeSimulation = Simulation<CascadeRaw, CascadeCommand>;

export function onCascade<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  input: DesignInput,
  interruption: Interruption = "not_allowed",
): CascadeSimulation {
  return simulate({ design, execution: cascadeExecution({ interruption }), input, now: 0 });
}

/** How long each spoken word lasts. */
export const wordMs = 250;

/** One output as the fake says it went. */
type FakeOutput = {
  readonly outputId: string;
  readonly kind: "reply" | "farewell";
  /** The reply's request; null for the farewell. */
  readonly request: ReplyRequest | null;
  /** The farewell's sentence; a reply's text once the model wrote it. */
  text: string | null;
  replied: boolean;
  cancelled: boolean;
  ended: boolean;
  /** When its audio ends playing on the page, once it has some. */
  endsAt: number | null;
};

export interface CascadeFake {
  /** Answers every command sent since it last answered. */
  answer(): void;
  /** The page attached. */
  ready(): void;
  /**
   * The model answers the oldest reply not yet answered: its words, a tool call when named, and
   * its end. Returns the output it answered.
   */
  reply(words: string, call?: string): string | null;
  /** The output's speech: its words with timestamps, played on the playhead, then its end. */
  speak(outputId: string, timestamps?: boolean): void;
  /**
   * The participant starts speaking, saying `words` so far: heard only while a recognition stream
   * is open and the page's audio reaches it.
   */
  speakUp(words?: string): boolean;
  /** The recognition stream takes the participant's turn as ended, with these words. */
  endTurn(words: string): void;
  /** A provider's operation is lost. */
  lose(): void;
  /**
   * The Runtime restarted: the commands sent so far and every provider stream were lost with it,
   * and a new driver answers what follows, with no stream open.
   */
  restarted(): void;
  outputs(): readonly FakeOutput[];
  /** The replies the model was asked for, in order. */
  requests(): readonly ReplyRequest[];
  listening(): boolean;
  /** How many recognition streams opened. */
  streams(): number;
  closed(): boolean;
}

export function fakeCascade(sim: CascadeSimulation): CascadeFake {
  let answeredUpTo = 0;
  let listening = false;
  let forwarding = false;
  let streams = 0;
  let closed = false;
  let heard: string | null = null;
  let calls = 0;
  let playhead = 0;
  const outputs: FakeOutput[] = [];

  const feed = (...raws: readonly CascadeRaw[]) => {
    if (closed) return;
    sim.raw(...raws);
  };

  const outputOf = (outputId: string) =>
    outputs.find((output) => output.outputId === outputId) ?? null;

  const answerOne = (command: CascadeCommand) => {
    switch (command.op) {
      case "listen":
        listening = true;
        forwarding = true;
        streams += 1;
        heard = null;

        return;
      case "deafen":
        listening = false;
        forwarding = false;
        heard = null;

        return;
      case "hold":
        forwarding = false;

        return;
      case "respond":
        outputs.push({
          outputId: command.outputId,
          kind: "reply",
          request: command.request,
          text: null,
          replied: false,
          cancelled: false,
          ended: false,
          endsAt: null,
        });

        return;
      case "say":
        outputs.push({
          outputId: command.outputId,
          kind: "farewell",
          request: null,
          text: command.text,
          replied: true,
          cancelled: false,
          ended: false,
          endsAt: null,
        });

        return;
      case "end_output": {
        const output = outputOf(command.outputId);

        if (output !== null) output.ended = true;

        return;
      }

      case "cancel_output": {
        const output = outputOf(command.outputId);

        if (output !== null && !output.cancelled) {
          output.cancelled = true;
          playhead = Math.min(playhead, sim.now());
        }

        return;
      }

      case "ending":
        if (command.operation === "settle_last_answer") {
          feed({
            type: "input.finalized",
            directiveId: command.directiveId,
            text: listening ? heard : null,
          });

          return;
        }

        if (command.operation === "discard_later_input") forwarding = false;

        if (command.operation === "release_session") {
          listening = false;
          forwarding = false;
        }

        feed({ type: "ending.answered", directiveId: command.directiveId });

        if (command.operation === "release_session") closed = true;
    }
  };

  return {
    answer() {
      for (let round = 0; round < 64; round += 1) {
        const commands = sim.commands();

        if (answeredUpTo >= commands.length) return;
        const command = commands[answeredUpTo];
        answeredUpTo += 1;

        if (command !== undefined) answerOne(command);
      }
    },
    ready() {
      feed({ type: "session.ready", sessionId: "cascade-session-1" });
    },
    reply(words, call) {
      const output = outputs.find((candidate) => candidate.kind === "reply" && !candidate.replied);

      if (output === undefined || closed) return null;
      output.replied = true;
      output.text = words;

      if (output.cancelled) return output.outputId;
      feed({ type: "reply.started", outputId: output.outputId });

      if (words !== "") feed({ type: "reply.text", outputId: output.outputId });

      if (call !== undefined) {
        calls += 1;
        feed({
          type: "reply.tool_call",
          outputId: output.outputId,
          callId: `call-${String(calls)}`,
          name: call,
        });
      }

      feed({
        type: "reply.completed",
        outputId: output.outputId,
        text: words,
        usage: { status: "valid", observations: [] },
        outputTokens: 1,
      });

      return output.outputId;
    },
    speak(outputId, timestamps = true) {
      const output = outputOf(outputId);

      if (output === null || output.cancelled || closed) return;
      const spoken = (output.text ?? "").split(/\s+/u).filter((word) => word !== "");
      const startsAt = Math.max(playhead, sim.now());

      if (spoken.length > 0) {
        feed({ type: "speech.audio", outputId, startsAt });
        const words: SpokenWord[] = spoken.map((text, index) => ({
          text,
          startMs: index * wordMs,
          endMs: (index + 1) * wordMs,
        }));

        if (timestamps) feed({ type: "speech.words", outputId, words });
        playhead = startsAt + spoken.length * wordMs;
        output.endsAt = playhead;
      }

      feed({
        type: "speech.ended",
        outputId,
        playbackEndsAt: output.endsAt,
        usage: { status: "valid", observations: [] },
      });
    },
    speakUp(words = "<words>") {
      if (closed || !forwarding || heard !== null) return false;
      heard = words;
      feed({ type: "input.started" });

      return true;
    },
    endTurn(words) {
      if (closed || !forwarding || heard === null) return;
      heard = null;
      feed({ type: "input.ended", text: words });
    },
    lose() {
      feed({ type: "provider.lost", part: "speech_input", code: "soniox_closed_1011" });
    },
    restarted() {
      answeredUpTo = sim.commands().length;
      listening = false;
      forwarding = false;
      heard = null;
    },
    outputs: () => outputs,
    requests: () => outputs.flatMap((output) => (output.request === null ? [] : [output.request])),
    listening: () => listening,
    streams: () => streams,
    closed: () => closed,
  };
}

/** The page attached, browser audio is ready, and the fake answers: the Run goes live. */
export function goLiveOnCascade(sim: CascadeSimulation, cascade: CascadeFake): void {
  cascade.answer();
  cascade.ready();
  sim.send({ source: "browser", kind: "browser_audio_ready" });
  cascade.answer();
}

/** A command as a short label: easier to read than whole commands. */
export function cascadeLabel(command: CascadeCommand): string {
  switch (command.op) {
    case "listen":
    case "deafen":
    case "hold":
      return command.op;
    case "respond":
      return `respond ${command.outputId}`;
    case "say":
      return `say ${command.outputId}: ${command.text}`;
    case "end_output":
      return `end ${command.outputId}`;
    case "cancel_output":
      return `cancel ${command.outputId}`;
    case "ending":
      return `ending ${command.operation}${command.outputId === null ? "" : ` ${command.outputId}`}`;
  }
}
