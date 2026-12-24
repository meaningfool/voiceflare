/**
 * Test support: Runs on the Cascade execution through the simulated host, with a fake Cascade
 * driver that answers the Performer's commands as the real driver and its providers do together:
 * a recognition stream that hears the participant only while one is open and the page's audio
 * reaches it, a model that answers each reply asked for and calls a tool only when its request
 * offered tools, and speech that plays each output's words, a word every 250 ms, on the page's
 * playhead, with their timestamps or without. It reports each recognition stream's usage as it
 * closes, answers every Ending operation, settling the last answer with the words the recognition
 * stream heard and not yet ended, and closes on the release. A recognition stream can also leak:
 * report speech after it was closed, as a late message would, whose turn never ends once Carry out
 * asked for a fresh stream. Its faults (`CascadeFaults`) make the providers misbehave as they can: a
 * finalization that settles nothing or never comes back, the model refusing a reply, and a
 * provider's operation lost on any part, with any of the codes the driver reports. Its decision
 * model takes each observation Carry out asks for, reports it started, and answers it when a
 * test says, with the answers given or a failure, as the driver would, cancelled or not: a
 * cancelled observation's answer is still sent, late, as a provider's could be. The release aborts
 * every observation it has not answered, as the driver's does, so nothing of one arrives after. As
 * a witness it keeps every reply's request, every observation's request and how it went, every
 * output it spoke, when its audio started and ended on the playhead, its words and whether it was
 * cancelled, and how many recognition streams opened. Inputs are the Runtime's own samples, whose
 * wording no model receives, or placeholders.
 *
 * Piece: run (test support)
 * Implements: none
 */
import type { DesignInput } from "../catalog.ts";
import type { Design } from "../designs/api/design.ts";
import type { ObservationAnswer } from "../executions/contract/events.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import type {
  CascadeCommand,
  CascadePart,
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
  silenceLimitMs: number | null = null,
): CascadeSimulation {
  const execution = cascadeExecution({ interruption });

  return simulate({ design, execution, input, silenceLimitMs, now: 0 });
}

/** How long each spoken word lasts. */
export const wordMs = 250;

/** How Cascade's providers misbehave, all along a Run. */
export type CascadeFaults = Readonly<{
  /**
   * How the recognition stream answers settling the last answer: with the words it heard, with
   * none, as when it could settle nothing, or never, its finalization lost.
   */
  finalization: "settled" | "empty" | "lost";
  /**
   * The reply the model refuses, counting the replies asked once the participant said something,
   * from 1; its operation is lost on the model's part. Null when it refuses none.
   */
  refusesReply: number | null;
  /** The part, and the code, of a provider's operation lost. */
  lost: Readonly<{ part: CascadePart; code: string }>;
}>;

/** Cascade's providers as they behave when nothing goes wrong. */
const steadyCascade: CascadeFaults = {
  finalization: "settled",
  refusesReply: null,
  lost: { part: "speech_input", code: "soniox_closed_1011" },
};

/** The code the model's provider refuses a reply with: its rate limit. */
const refusalCode = "cerebras_http_429_token_quota_exceeded";

/** One output as the fake says it went. */
export type FakeOutput = {
  readonly outputId: string;
  readonly kind: "reply" | "farewell";
  /** The reply's request; null for the farewell. */
  readonly request: ReplyRequest | null;
  /** The farewell's sentence; a reply's text once the model wrote it. */
  text: string | null;
  replied: boolean;
  /** The tool its reply called, if any: only a reply whose request offered tools calls one. */
  called: string | null;
  cancelled: boolean;
  /** When it was cancelled, by the fake's clock. */
  cancelledAt: number | null;
  /** Carry out sent its end to the page. */
  ended: boolean;
  /** When its audio starts playing on the page, once it has some. */
  startsAt: number | null;
  /** When its audio ends playing on the page, once it has some. */
  endsAt: number | null;
  /** The words its speech said, timed from its audio's start, with timestamps or without. */
  words: readonly SpokenWord[];
  timestamps: boolean;
  /** Its speech completed. */
  spoken: boolean;
};

/** What an observation asks the decision model, as Carry out sends it. */
type ObservationRequest = Extract<CascadeCommand, { op: "observe" }>["request"];

/** One observation as the fake's decision model says it went. */
type FakeObservation = {
  readonly observationId: string;
  readonly request: ObservationRequest;
  /** Carry out cancelled it. */
  cancelled: boolean;
  /** The decision model answered it, or failed to. */
  settled: boolean;
};

/** How the decision model settles an observation: these answers, or a failure. */
type ObservationOutcome =
  | Readonly<{ kind: "answer"; answers: Readonly<Record<string, ObservationAnswer>> }>
  | Readonly<{ kind: "fail"; code: string }>;

export interface CascadeFake {
  /** Answers every command sent since it last answered. */
  answer(): void;
  /** The page attached, once. */
  ready(): void;
  /**
   * The model answers the oldest reply not yet answered: its words, a tool call when named and the
   * reply's request offered tools, and its end. A request that offered none gets no call, as a
   * model can only call a tool it was offered. Returns the output it answered.
   */
  reply(words: string, call?: string): string | null;
  /** The output's speech starts: its words, with timestamps or without, on the playhead. */
  play(outputId: string, timestamps?: boolean): void;
  /** The output's speech completes. */
  complete(outputId: string): void;
  /** The output's speech: `play`, then `complete`. */
  speak(outputId: string, timestamps?: boolean): void;
  /**
   * The participant starts speaking, saying `words` so far: heard only while a recognition stream
   * is open and the page's audio reaches it, or as a leak, from a stream already closed.
   */
  speakUp(words?: string, leak?: boolean): boolean;
  /**
   * The recognition stream takes the participant's turn as ended, with these words: never, once
   * Carry out asked for a fresh stream in its place.
   */
  endTurn(words: string): void;
  /** A provider's operation is lost. */
  lose(): void;
  /**
   * The decision model settles the oldest observation it has not settled yet, cancelled or not,
   * as `outcome` says, or each of its questions answered by `answer` when it is a function. Once
   * the release closed the driver, which aborted every observation, it settles none. Returns the
   * observation it settled.
   */
  settleObservation(
    outcome: ObservationOutcome | ((question: string) => ObservationAnswer),
  ): FakeObservation | null;
  /** Every observation Carry out asked for, in order. */
  observations(): readonly FakeObservation[];
  /**
   * The Runtime restarted: the commands sent so far, every provider stream and every observation
   * were lost with it, and a new driver answers what follows, with no stream open.
   */
  restarted(): void;
  outputs(): readonly FakeOutput[];
  /**
   * The output the page plays or will play: requested, not played to its end, and neither
   * cancelled nor cut by a cancel Carry out sent, which the driver acts on at once.
   */
  pending(): readonly FakeOutput[];
  /**
   * The commands Carry out sent that the fake has not answered yet: none sent before a restart,
   * which the lost driver never answers.
   */
  unanswered(): readonly CascadeCommand[];
  /** The replies the model was asked for, in order. */
  requests(): readonly ReplyRequest[];
  listening(): boolean;
  /** Whether the participant's speech is heard and its turn has not ended. */
  speaking(): boolean;
  /** How many recognition streams opened. */
  streams(): number;
  closed(): boolean;
}

export function fakeCascade(
  sim: CascadeSimulation,
  faults: CascadeFaults = steadyCascade,
): CascadeFake {
  let answeredUpTo = 0;
  let listening = false;
  let forwarding = false;
  let streams = 0;
  let closed = false;
  let attached = false;
  let heard: string | null = null;
  /** How many commands had been sent when the participant was last heard to start speaking. */
  let heardAfter = 0;
  let calls = 0;
  let playhead = 0;
  const outputs: FakeOutput[] = [];
  const observations: FakeObservation[] = [];

  const feed = (...raws: readonly CascadeRaw[]) => {
    if (closed) return;
    sim.raw(...raws);
  };

  const outputOf = (outputId: string) =>
    outputs.find((output) => output.outputId === outputId) ?? null;

  const requested = (
    outputId: string,
    kind: FakeOutput["kind"],
    request: ReplyRequest | null,
    text: string | null,
  ): FakeOutput => ({
    outputId,
    kind,
    request,
    text,
    replied: kind === "farewell",
    called: null,
    cancelled: false,
    cancelledAt: null,
    ended: false,
    startsAt: null,
    endsAt: null,
    words: [],
    timestamps: true,
    spoken: false,
  });

  const closeStream = () => {
    if (!listening) return;
    listening = false;
    forwarding = false;
    heard = null;
    feed({
      type: "usage",
      componentRole: "speech_to_text",
      key: `speech_to_text:stream-${String(streams)}`,
      usage: { status: "valid", observations: [] },
    });
  };

  const answerOne = (command: CascadeCommand) => {
    switch (command.op) {
      case "listen":
        closeStream();
        listening = true;
        forwarding = true;
        streams += 1;
        heard = null;

        return;
      case "deafen":
        return closeStream();
      case "hold":
        forwarding = false;

        return;
      case "respond":
        outputs.push(requested(command.outputId, "reply", command.request, null));

        return;
      case "say":
        outputs.push(requested(command.outputId, "farewell", null, command.text));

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
          output.cancelledAt = sim.now();
          playhead = Math.min(playhead, sim.now());
        }

        return;
      }

      case "observe":
        observations.push({
          observationId: command.observationId,
          request: command.request,
          cancelled: false,
          settled: false,
        });
        // The decision model was asked: its usage will settle under the observation's id.
        feed({ type: "observation.started", observationId: command.observationId });

        return;
      case "cancel_observation": {
        const observation = observations.find(
          (candidate) => candidate.observationId === command.observationId,
        );

        if (observation !== undefined) observation.cancelled = true;

        return;
      }

      case "ending":
        if (command.operation === "settle_last_answer") {
          if (faults.finalization === "lost" && listening) return;
          feed({
            type: "input.finalized",
            directiveId: command.directiveId,
            text: listening && faults.finalization === "settled" ? heard : null,
          });

          return;
        }

        if (command.operation === "discard_later_input") forwarding = false;

        if (command.operation === "release_session") closeStream();
        feed({ type: "ending.answered", directiveId: command.directiveId });

        if (command.operation === "release_session") {
          closed = true;

          // The release aborts every observation still unanswered: nothing of one can arrive.
          for (const observation of observations) observation.settled = true;
        }
    }
  };

  /**
   * Whether Carry out cancelled the output: the driver stops its speech and clears it at once, so
   * none of its audio plays after, whether or not the fake answered the cancel yet.
   */
  const cancelSent = (outputId: string) =>
    sim
      .commands()
      .some((command) => command.op === "cancel_output" && command.outputId === outputId);

  /**
   * Whether Carry out asked for a fresh recognition stream since the participant started speaking:
   * the driver replaces the stream at once, and reads nothing more from the old one, whether or
   * not the fake answered the command yet.
   */
  const replaced = () =>
    sim
      .commands()
      .slice(heardAfter)
      .some((command) => command.op === "listen");

  const play = (outputId: string, timestamps = true) => {
    const output = outputOf(outputId);

    // Speech that completed, with audio or none, plays nothing more.
    if (
      output === null ||
      output.cancelled ||
      cancelSent(outputId) ||
      output.startsAt !== null ||
      output.spoken ||
      closed
    )
      return;
    const spoken = (output.text ?? "").split(/\s+/u).filter((word) => word !== "");

    if (spoken.length === 0) return;
    const startsAt = Math.max(playhead, sim.now());
    output.startsAt = startsAt;
    output.timestamps = timestamps;
    output.words = spoken.map((text, index) => ({
      text,
      startMs: index * wordMs,
      endMs: (index + 1) * wordMs,
    }));
    playhead = startsAt + spoken.length * wordMs;
    output.endsAt = playhead;
    feed({ type: "speech.audio", outputId, startsAt });

    if (timestamps) feed({ type: "speech.words", outputId, words: output.words });
  };

  const complete = (outputId: string) => {
    const output = outputOf(outputId);

    if (output === null || output.cancelled || output.spoken || !output.replied || closed) return;
    output.spoken = true;
    feed({
      type: "speech.ended",
      outputId,
      playbackEndsAt: output.endsAt,
      usage: { status: "valid", observations: [] },
    });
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
      // The page attaches once.
      if (attached) return;
      attached = true;
      feed({ type: "session.ready", sessionId: "cascade-session-1" });
    },
    reply(words, call) {
      const output = outputs.find((candidate) => candidate.kind === "reply" && !candidate.replied);

      if (output === undefined || closed) return null;
      const answering = outputs.filter(
        (candidate) =>
          candidate.kind === "reply" &&
          candidate.request?.history.some((turn) => turn.role === "participant") === true,
      );

      if (
        !output.cancelled &&
        faults.refusesReply !== null &&
        answering[faults.refusesReply - 1] === output
      ) {
        // The model refuses it: the reply never starts, its operation is lost, and there is no
        // speech to play.
        output.replied = true;
        output.text = "";
        output.spoken = true;
        feed({ type: "provider.lost", part: "language_model", code: refusalCode });

        return null;
      }

      output.replied = true;
      output.text = words;

      if (output.cancelled) return output.outputId;
      feed({ type: "reply.started", outputId: output.outputId });

      if (words !== "") feed({ type: "reply.text", outputId: output.outputId });

      if (call !== undefined && (output.request?.tools.length ?? 0) > 0) {
        calls += 1;
        output.called = call;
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
    play,
    complete,
    speak(outputId, timestamps = true) {
      play(outputId, timestamps);
      complete(outputId);
    },
    speakUp(words = "<words>", leak = false) {
      if (closed || heard !== null || !(forwarding || leak)) return false;
      heard = words;
      heardAfter = sim.commands().length;
      feed({ type: "input.started" });

      return true;
    },
    endTurn(words) {
      if (closed || heard === null) return;
      heard = null;

      if (replaced()) return;
      feed({ type: "input.ended", text: words });
    },
    lose() {
      feed({ type: "provider.lost", ...faults.lost });
    },
    settleObservation(outcome) {
      const observation = observations.find((candidate) => !candidate.settled);

      if (observation === undefined || closed) return null;
      observation.settled = true;
      const { observationId } = observation;

      if (typeof outcome === "function")
        feed({
          type: "observation.completed",
          observationId,
          answers: Object.fromEntries(
            Object.keys(observation.request.questions).map((name) => [name, outcome(name)]),
          ),
        });
      else if (outcome.kind === "answer")
        feed({ type: "observation.completed", observationId, answers: outcome.answers });
      else feed({ type: "observation.failed", observationId, code: outcome.code });

      return observation;
    },
    observations: () => observations,
    restarted() {
      answeredUpTo = sim.commands().length;
      listening = false;
      forwarding = false;
      heard = null;

      // The observations died with the driver that asked them: nothing of theirs can arrive.
      for (const observation of observations) observation.settled = true;
    },
    outputs: () => outputs,
    pending: () =>
      outputs.filter(
        (output) =>
          !output.cancelled &&
          !cancelSent(output.outputId) &&
          !(output.spoken && (output.endsAt === null || output.endsAt <= sim.now())),
      ),
    unanswered: () => sim.commands().slice(answeredUpTo),
    requests: () => outputs.flatMap((output) => (output.request === null ? [] : [output.request])),
    listening: () => listening,
    speaking: () => heard !== null,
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
    case "observe":
      return `observe ${command.observationId}`;
    case "cancel_observation":
      return `cancel observation ${command.observationId}`;
    case "ending":
      return `ending ${command.operation}${command.outputId === null ? "" : ` ${command.outputId}`}`;
  }
}
