/**
 * Test support: generated histories over the pure core. A history is a sequence of actions,
 * generated with `effect/Arbitrary`, that a world turns into what the Run's drivers, browser,
 * clock and Runtime would deliver: events the route table admits, clock advances to the next due
 * timer, and restarts. Each world runs one design on one execution through the simulated host,
 * with the execution's own driver message sequences and a fake provider that answers what Carry
 * out sends. Most histories start with the Run live. After the generated actions, the history
 * winds down: its generated ending (nothing, Stop, a restart or a provider failure, at once or once
 * the Run is closing) acts on a Run still running; then the provider keeps answering and playing,
 * the clock keeps advancing and every delivery attempt is answered, until nothing is left to
 * happen.
 *
 * The trace keeps every pass with the stored state before and after it, and every restart, so the
 * invariants the plan states can be checked over it after the fact. The expected values come from
 * the plan, not from the core: the delivery contract's lists of outcomes and end reasons (D12),
 * the phase order
 * (D23), 30 s for delivery (D27), the closing's declared cap (D5), and, for Invariant 8, what the
 * fake OpenAI says was speaking or cut when the participant spoke.
 *
 * The worlds deliver what a provider could: a reply's words only while it is being produced, its
 * audio played only once it has been produced, a call only from a reply still being produced, and
 * nothing from the lost session after a restart. OpenAI also acts on its own: it adds a reply's
 * audio item to its response, ends a reply without completing it, fails a transcription, raises
 * an error on the side connection without closing it, and, as its WebRTC call does even with
 * `interrupt_response` off, cuts the reply playing when it hears speech (#10). Its call answers
 * every hang-up of a history the same way: most hang up, others refuse, leave it unknown or time
 * out, as the call driver reports them. Every message type the Realtime drivers deliver is in a
 * coverage table the compiler holds to `RealtimeRaw`, with what feeds it, and the histories must
 * feed each of its variants at least once.
 *
 * Every design runs with interruption not allowed, and one also with it allowed, so Invariant 8
 * is checked both ways. Inputs are the Runtime's own samples, whose wording no model receives,
 * with shorter durations so generated clock advances reach them.
 *
 * Piece: run (test support)
 * Implements: none
 */
import { Arbitrary, Effect, Match, Schema } from "effect";
import {
  isRuntimeEndReason,
  runtimeTerminalOutcomes,
} from "../../shared/runtimeControllerCallback.ts";
import type { DesignInput } from "../catalog.ts";
import type { Design } from "../designs/api/design.ts";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import type { ResponseStatus } from "../executions/realtime/fakeDrivers.testing.ts";
import type { RealtimeCommand, RealtimeRaw } from "../executions/realtime/messages.ts";
import type { DeliveryOutcome } from "../lifecycle/lifecycle.ts";
import type { Phase } from "../lifecycle/phases.ts";
import type { TranscriptEntry } from "../record/record.ts";
import type { DeliveredResult } from "../record/result.ts";
import { withFarewell, withoutFarewell } from "../designs/api/inputSamples.testing.ts";
import { nextDueAt } from "./clock.ts";
import type { OutsideEvent } from "./events.ts";
import type { Stored } from "./pass.ts";
import {
  fakeOpenAi,
  feed as feedRealtime,
  onRealtime,
  recorded as realtimeRecorded,
  type HangupAnswer,
  type ProviderCut,
  type RealtimeSimulation,
} from "./realtime.testing.ts";
import type { Simulation, SimulatedPass } from "./simulation.testing.ts";

// Actions

type ToolName = "finish" | "unknown_tool";

export type Action =
  | Readonly<{ kind: "connect" }>
  | Readonly<{ kind: "audio_ready" }>
  /** The provider answers every command sent to it since it last answered. */
  | Readonly<{ kind: "provider" }>
  /** The reply being produced gets words. */
  | Readonly<{ kind: "produce" }>
  /** The reply being produced is complete. */
  | Readonly<{ kind: "finish" }>
  /** An output that was produced finishes playing at the browser. */
  | Readonly<{ kind: "play" }>
  /**
   * The participant starts speaking. OpenAI's WebRTC call may cut the reply playing as it hears
   * it: how it reports that, or not at all. When it would cut one and none plays yet, the
   * participant starts speaking over the next reply that plays.
   */
  | Readonly<{ kind: "speech"; cut: ProviderCut | "none" }>
  /** The participant stops: the transcript arrives, fails, or never arrives. */
  | Readonly<{ kind: "turn_end"; transcript: TranscriptOutcome }>
  /** OpenAI adds the audio item of the reply being produced to its response. */
  | Readonly<{ kind: "item_added" }>
  /** OpenAI ends the reply being produced on its own, without completing it. */
  | Readonly<{ kind: "abandon"; status: Exclude<ResponseStatus, "completed"> }>
  /** The side connection raises an error event and stays open. */
  | Readonly<{ kind: "side_error" }>
  | Readonly<{ kind: "call"; tool: ToolName }>
  | Readonly<{ kind: "stop" }>
  | Readonly<{ kind: "presence"; report: "present" | "absent" | "silent" }>
  | Readonly<{ kind: "failure" }>
  | Readonly<{ kind: "connection_lost" }>
  /** The clock advances to the next due timer, if one is set. */
  | Readonly<{ kind: "advance" }>
  | Readonly<{ kind: "restart"; downtimeMs: number }>
  /** The outcome of the delivery attempt in flight, if one is. */
  | Readonly<{ kind: "delivery"; outcome: DeliveryOutcome }>;

type TranscriptOutcome = "completed" | "failed" | "none";

const tools: readonly ToolName[] = ["finish", "unknown_tool"];
const reports = ["present", "absent", "silent"] as const;

/**
 * How OpenAI answers speech over a reply playing: a third of the time it cuts nothing, as it does
 * in a shrunk history.
 */
const speechCuts: readonly (ProviderCut | "none")[] = [
  "none",
  "cleared_and_truncated",
  "truncated",
  "none",
  "cleared_unnamed",
  "truncated",
];

/** Most transcripts arrive; the first and fifth never do, the last fails. */
const transcriptOutcomes: readonly TranscriptOutcome[] = [
  "none",
  "completed",
  "completed",
  "completed",
  "none",
  "failed",
];

const unfinished = ["incomplete", "failed", "cancelled"] as const;

/** No downtime; past the presence grace and the time limit; past delivery's limit. */
const downtimes = [0, 20_000, 45_000] as const;
const deliveryOutcomes = ["delivered", "temporary_failure", "permanent_refusal"] as const;

/** How OpenAI's call answers a hang-up when it does not hang up: refused, unknown, timed out. */
const unansweredHangUps: readonly HangupAnswer[] = ["failed", "uncertain", "timed_out"];

function pick<Item>(items: readonly Item[], index: number): Item {
  const item = items[index % items.length];

  if (item === undefined) throw new Error("nothing to pick from");

  return item;
}

/**
 * How often each action is generated, out of the total, and how its argument picks its details.
 * The first is the most frequent and harmless, so shrinking a roll towards zero removes harm.
 */
const weighted: readonly (readonly [number, (arg: number) => Action])[] = [
  [16, () => ({ kind: "provider" })],
  [3, () => ({ kind: "connect" })],
  [3, () => ({ kind: "audio_ready" })],
  [12, () => ({ kind: "produce" })],
  [9, () => ({ kind: "finish" })],
  [11, () => ({ kind: "play" })],
  [8, (arg) => ({ kind: "speech", cut: pick(speechCuts, arg) })],
  [9, (arg) => ({ kind: "turn_end", transcript: pick(transcriptOutcomes, arg) })],
  [9, (arg) => ({ kind: "call", tool: pick(tools, arg) })],
  [9, () => ({ kind: "advance" })],
  [3, (arg) => ({ kind: "presence", report: pick(reports, arg) })],
  [1, () => ({ kind: "stop" })],
  [1, () => ({ kind: "failure" })],
  [1, () => ({ kind: "connection_lost" })],
  [1, (arg) => ({ kind: "restart", downtimeMs: pick(downtimes, arg) })],
  [2, (arg) => ({ kind: "delivery", outcome: pick(deliveryOutcomes, arg) })],
  [4, () => ({ kind: "item_added" })],
  [2, (arg) => ({ kind: "abandon", status: pick(unfinished, arg) })],
  [1, () => ({ kind: "side_error" })],
];

const totalWeight = weighted.reduce((sum, [weight]) => sum + weight, 0);

function actionOf(roll: Readonly<{ roll: number; arg: number }>): Action {
  let remaining = roll.roll;

  for (const [weight, make] of weighted) {
    if (remaining < weight) return make(roll.arg);
    remaining -= weight;
  }

  throw new Error(`roll ${String(roll.roll)} is out of range`);
}

const Roll = Schema.Struct({
  roll: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: totalWeight - 1 })),
  arg: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
});

const endings = ["none", "stop", "restart", "failure"] as const;

/**
 * How the history ends a Run the actions left active: nothing (the time limit and the closing
 * play out), Stop, a restart or a provider failure; at once, or once the Run is closing.
 */
type Ending = Readonly<{ act: (typeof endings)[number]; at: "now" | "closing" }>;

export type History = Readonly<{
  /** How far the Run gets before the generated actions: most histories start live. */
  opening: "live" | "connected" | "none";
  actions: readonly Action[];
  ending: Ending;
  /** The outcomes of the delivery attempts while winding down, in turn; then temporary failures. */
  settle: readonly DeliveryOutcome[];
  /** How OpenAI's call answers every hang-up: most hang up. */
  hangUp: HangupAnswer;
}>;

const smallInt = (maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum })));

const histories: Arbitrary.Arbitrary<History> = Arbitrary.all({
  opening: Arbitrary.map(smallInt(5), (roll) =>
    roll < 4 ? "live" : roll === 4 ? "connected" : "none",
  ),
  actions: Arbitrary.array(Arbitrary.map(Arbitrary.schema(Roll), actionOf), { maxLength: 60 }),
  ending: Arbitrary.map(smallInt(7), (roll) => ({
    act: pick(endings, roll),
    at: roll < 4 ? ("closing" as const) : ("now" as const),
  })),
  settle: Arbitrary.array(Arbitrary.schema(Schema.Literals(deliveryOutcomes)), { maxLength: 3 }),
  hangUp: Arbitrary.map(smallInt(5), (roll): HangupAnswer =>
    roll < 3 ? "ok" : pick(unansweredHangUps, roll - 3),
  ),
});

// What the histories feed of each message the Realtime drivers deliver

/**
 * How the histories feed a message type: the action, or the fake OpenAI's answer, that feeds it,
 * and the variants of it each fuzz run must feed, when it has several; or why no history feeds
 * it.
 */
type Coverage =
  | Readonly<{ fedBy: string; variants?: readonly string[] }>
  | Readonly<{ outOfScope: string }>;

/**
 * One entry per message type the Realtime drivers deliver: a type added to `RealtimeRaw` fails to
 * compile until the histories feed it or its entry says why they do not
 * (`histories.typecheck.ts`).
 */
export type RealtimeCoverage = { readonly [Type in RealtimeRaw["type"]]: Coverage };

const realtimeCoverage: RealtimeCoverage = {
  "call.connected": { fedBy: "`connect`, and every opening but none" },
  "call.hung_up": {
    fedBy: "the fake's answer to a hang-up, as the history has it answer",
    variants: ["ok", "failed", "uncertain", "uncertain, timed out"],
  },
  "call.lost": { fedBy: "`failure`, and a history that ends with one" },
  "side.error": { fedBy: "`side_error`" },
  "side.unavailable": { fedBy: "the fake's answer to every side command after a restart" },
  "session.closed": { fedBy: "`connection_lost`" },
  "session.updated": { fedBy: "the fake's answer to a session update" },
  "input_audio_buffer.speech_started": { fedBy: "`speech`, and `turn_end` with none started" },
  "input_audio_buffer.speech_stopped": { fedBy: "`turn_end`" },
  "input_audio_buffer.committed": { fedBy: "`turn_end`, and the fake's answer to a commit" },
  "input_audio_buffer.cleared": { fedBy: "the fake's answer to an input clear" },
  "conversation.item.input_audio_transcription.completed": {
    fedBy: "`turn_end` whose transcript arrives, and the fake's answer to a commit",
  },
  "conversation.item.input_audio_transcription.failed": {
    fedBy: "`turn_end` whose transcription fails",
  },
  "response.created": {
    fedBy: "the fake's answer to a reply asked for, and `turn_end` while turns start replies",
  },
  "response.function_call_arguments.done": { fedBy: "`call`" },
  "response.output_audio_transcript.delta": { fedBy: "`produce`" },
  "response.output_audio_transcript.done": { fedBy: "`finish`" },
  "response.done": {
    fedBy: "`finish`, `abandon`, and the fake's answer to a cancel",
    variants: ["completed", "cancelled", "failed", "incomplete"],
  },
  "output_audio_buffer.started": { fedBy: "`produce`" },
  "output_audio_buffer.stopped": { fedBy: "`play`" },
  "output_audio_buffer.cleared": {
    fedBy: "the fake's answer to an output clear, and `speech` when OpenAI cuts the reply playing",
    variants: ["named", "unnamed"],
  },
  "response.output_item.added": { fedBy: "`item_added`" },
  "conversation.item.truncated": { fedBy: "`speech` when OpenAI cuts the reply playing" },
  error: {
    fedBy: "the fake's answer to a cancel of a reply no longer produced, or to an empty commit",
  },
};

/** A message's variant, as the coverage table names it. */
function variantOf(raw: RealtimeRaw): string {
  if (raw.type === "response.done") return `${raw.type} · ${raw.response.status}`;

  if (raw.type === "output_audio_buffer.cleared")
    return `${raw.type} · ${raw.response_id === null ? "unnamed" : "named"}`;

  if (raw.type === "call.hung_up")
    return `${raw.type} · ${raw.status}${raw.timedOut ? ", timed out" : ""}`;

  return raw.type;
}

/** Every variant the coverage table says the histories feed. */
const expectedVariants: readonly string[] = Object.entries(realtimeCoverage).flatMap(
  ([type, coverage]: readonly [string, Coverage]) =>
    "outOfScope" in coverage
      ? []
      : (coverage.variants?.map((variant) => `${type} · ${variant}`) ?? [type]),
);

/**
 * The variants the coverage table expects that no history fed, and those fed that it does not
 * name.
 */
export function uncovered(
  fed: Iterable<string>,
): Readonly<{ missing: readonly string[]; unexpected: readonly string[] }> {
  const seen = new Set(fed);

  return {
    missing: expectedVariants.filter((variant) => !seen.has(variant)),
    unexpected: [...seen].filter((variant) => !expectedVariants.includes(variant)).sort(),
  };
}

// Worlds: one design on one execution, through the simulated host

/**
 * When something happened at the provider: the commands already sent then and, among what
 * happened between the same two commands, its order. A command at index `i` was sent after every
 * moment with `sentBefore <= i`.
 */
type Moment = Readonly<{ sentBefore: number; order: number }>;

/** A tool call the provider made, when, and the phase it found. */
type ToolCallSeen = Moment & Readonly<{ callId: string; phase: Phase }>;

/** Realtime only: what X4 needs to know about tool calls and replies. */
type ToolCallWatch<Command> = Readonly<{
  calls: readonly ToolCallSeen[];
  /** When OpenAI created each reply it started on its own. */
  automaticReplies: readonly Moment[];
  /** Whether the command asks for a reply. */
  asksForReply(command: Command): boolean;
  /** The call a command answers, if it answers one. */
  answers(command: Command): string | null;
}>;

/** Speech the participant started, as the world saw it then. */
type SpeechSeen = Readonly<{
  itemId: string;
  phase: Phase;
  /**
   * The agent was speaking, as the fake OpenAI says: a reply it was producing or whose
   * audio played, that neither OpenAI nor the Runtime had cut.
   */
  over: boolean;
  /** The reply whose audio played then, that neither OpenAI nor the Runtime had cut, if any. */
  playing: string | null;
  /** Whether the Runtime cut the agent as the speech started: a cancel or a clear. */
  stopped: boolean;
  /** The reply OpenAI started on its own at the turn's end, while live, if it started one. */
  answeredBy: string | null;
}>;

/** A reply OpenAI cut on its own on hearing speech, when, and the text it had produced then. */
type CutSeen = Readonly<{
  responseId: string;
  phase: Phase;
  text: string;
  /** Whether the Runtime had already asked to cancel the reply or clear what played. */
  runtimeFirst: boolean;
}>;

/** Realtime only: what Invariant 8 needs to know. */
type InterruptionLog = Readonly<{
  setting: Interruption;
  speech: readonly SpeechSeen[];
  cuts: readonly CutSeen[];
  /** How many sessions the Runtime set up or updated with OpenAI's turn detection interrupting. */
  interruptingSessions: number;
}>;

/** The simulated host, without what depends on the execution's raw messages. */
type Host<Command> = Pick<
  Simulation<never, Command>,
  "now" | "stored" | "passes" | "commands" | "deliveries" | "send" | "advance" | "presence"
>;

interface World<Command> {
  host: Host<Command>;
  /** The time of the next clock item, stored or in memory, or null. */
  nextDue(): number | null;
  phase(): Phase;
  connect(): void;
  provider(): void;
  produce(): void;
  finish(): void;
  play(): void;
  speech(cut: ProviderCut | "none"): void;
  turnEnd(transcript: TranscriptOutcome): void;
  call(tool: ToolName): void;
  itemAdded(): void;
  abandon(status: Exclude<ResponseStatus, "completed">): void;
  sideError(): void;
  failure(): void;
  connectionLost(): void;
  /** The Runtime restarts: the lost session sends nothing more, its commands go unanswered. */
  restart(downtimeMs: number): void;
  /** Whether the command carries out a decided step: it asks for speech. */
  speaks(command: Command): boolean;
  /** Whether the command cuts the agent: it cancels a reply or clears what plays. */
  stops(command: Command): boolean;
  toolCalls: ToolCallWatch<Command> | null;
  /** Realtime only: what Invariant 8 needs to know, as it stands. */
  interruption(): InterruptionLog | null;
  /** The variants of the raw messages fed so far, as the coverage table names them. */
  fed(): readonly string[];
}

/**
 * A sample input with durations generated advances reach: a 20 s time limit and, when given, a
 * closing cap; without one the closing keeps its 45 s default.
 */
function shortened(input: DesignInput, maximumClosingDurationMs?: number): DesignInput {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error("the sample is not an object");
  const closing = maximumClosingDurationMs === undefined ? {} : { maximumClosingDurationMs };

  return { ...input, durationMs: 20_000, ...closing };
}

/** Whether a session the Runtime sets up or updates lets OpenAI's turn detection cut a reply. */
function interrupting(command: RealtimeCommand): boolean {
  if (command.driver === "call")
    return command.op === "create" && command.session.turnDetection?.interrupt_response === true;

  return (
    command.event.type === "session.update" &&
    command.event.session.audio.input.turn_detection?.interrupt_response === true
  );
}

/** Whether the command cuts the agent: it cancels a reply or clears what plays. */
function stopsTheAgent(command: RealtimeCommand): boolean {
  return (
    command.driver === "side" &&
    (command.event.type === "response.cancel" || command.event.type === "output_audio_buffer.clear")
  );
}

function realtimeWorld<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  input: DesignInput,
  interruption: Interruption,
  hangUp: HangupAnswer,
): World<RealtimeCommand> {
  const simulated = onRealtime(design, input, interruption);
  const fed = new Set<string>();

  // Every message fed to the Run, whoever feeds it, counts towards the coverage table.
  const sim: RealtimeSimulation = {
    ...simulated,
    raw(...messages) {
      for (const message of messages) fed.add(variantOf(message));
      simulated.raw(...messages);
    },
  };

  const openai = fakeOpenAi(sim);
  openai.answerHangUps(hangUp);
  let connected = false;
  let restarted = false;
  let speaking: string | null = null;
  /** How OpenAI will cut the next reply that plays, which the participant waits to speak over. */
  let speechOver: ProviderCut | null = null;
  const calls: ToolCallSeen[] = [];
  const automaticReplies: Moment[] = [];
  const speech: SpeechSeen[] = [];
  const cuts: CutSeen[] = [];
  /** How many commands had been sent when each reply's audio started. */
  const audioFrom = new Map<string, number>();
  let order = 0;

  const moment = (sentBefore: number): Moment => {
    order += 1;

    return { sentBefore, order };
  };

  const phase = () => sim.run().stored.lifecycle.phase;
  const producing = () => openai.states().find(({ generating }) => generating);

  /**
   * Whether the Runtime asked, among its first `sent` commands, to cancel the reply or to clear
   * what played once its audio started: a clear names no reply, so any counts.
   */
  const stoppedByRuntime = (responseId: string, sent = sim.commands().length) =>
    sim
      .commands()
      .slice(0, sent)
      .some(
        (command, index) =>
          command.driver === "side" &&
          ((command.event.type === "response.cancel" && command.event.response_id === responseId) ||
            (command.event.type === "output_audio_buffer.clear" &&
              index >= (audioFrom.get(responseId) ?? Infinity))),
      );

  /** The replies the agent speaks with, as the fake OpenAI says: produced or playing. */
  const heard = () =>
    openai
      .states()
      .filter(
        ({ responseId, generating, audio }) =>
          (audio === "playing" || (generating && audio !== "cleared")) &&
          !stoppedByRuntime(responseId),
      );

  /** The participant starts speaking: what was speaking then is kept with the item. */
  const startSpeech = (): string => {
    const speakingNow = heard();
    const at = phase();
    const sent = sim.commands().length;
    const itemId = openai.startSpeaking("<answer>");
    speech.push({
      itemId,
      phase: at,
      over: speakingNow.length > 0,
      playing: speakingNow.find(({ audio }) => audio === "playing")?.responseId ?? null,
      stopped: sim.commands().slice(sent).some(stopsTheAgent),
      answeredBy: null,
    });

    return itemId;
  };

  /** OpenAI's WebRTC call cuts the reply playing as it hears the speech: kept with what it had. */
  const cutOnSpeech = (cut: ProviderCut) => {
    const at = phase();
    const sent = sim.commands().length;
    const responseId = openai.cutOnSpeech(cut);
    const reply = openai.states().find((state) => state.responseId === responseId);

    if (reply !== undefined)
      cuts.push({
        responseId: reply.responseId,
        phase: at,
        text: reply.text,
        runtimeFirst: stoppedByRuntime(reply.responseId, sent),
      });
  };

  return {
    host: sim,
    nextDue: () => nextDueAt(sim.run().memory.clock, sim.run().stored.lifecycle.timers),
    phase,
    connect() {
      if (connected || restarted) return;
      connected = true;
      feedRealtime(sim, realtimeRecorded.connected("call-1"));
    },
    provider() {
      openai.answer();
    },
    produce() {
      const reply = producing();

      if (restarted || reply === undefined) return;

      if (reply.audio === "none") audioFrom.set(reply.responseId, sim.commands().length);
      openai.speak(reply.responseId, ["<words> "]);

      // The participant waiting to speak over a reply does, as soon as one plays.
      if (speechOver !== null && speaking === null) {
        const cut = speechOver;
        speechOver = null;
        speaking = startSpeech();
        cutOnSpeech(cut);
      }
    },
    finish() {
      const reply = producing();

      if (!restarted && reply !== undefined) openai.finish(reply.responseId);
    },
    itemAdded() {
      const reply = producing();

      if (!restarted && reply !== undefined) openai.addItem(reply.responseId);
    },
    abandon(status) {
      const reply = producing();

      if (!restarted && reply !== undefined) openai.finish(reply.responseId, status);
    },
    sideError() {
      if (!restarted) feedRealtime(sim, realtimeRecorded.sideError());
    },
    play() {
      const reply = openai
        .states()
        .find(({ generating, audio }) => !generating && audio === "playing");

      if (!restarted && reply !== undefined) openai.play(reply.responseId);
    },
    speech(cut) {
      if (restarted || speaking !== null) return;

      // Speech OpenAI would cut a reply for starts over the next reply that plays, if none plays.
      if (cut !== "none" && !openai.states().some(({ audio }) => audio === "playing")) {
        speechOver = cut;

        return;
      }

      speaking = startSpeech();

      if (cut !== "none") cutOnSpeech(cut);
    },
    turnEnd(transcript) {
      if (restarted) return;
      const itemId = speaking ?? startSpeech();
      speaking = null;
      const sentBefore = sim.commands().length;
      const replies = openai.states().length;
      const live = phase() === "live";
      openai.endTurn(itemId, transcript === "completed" ? "<answer>" : null);

      if (openai.states().length > replies) {
        automaticReplies.push(moment(sentBefore));
        const index = speech.findIndex((seen) => seen.itemId === itemId);
        const seen = speech[index];

        if (live && seen !== undefined) speech[index] = { ...seen, answeredBy: openai.latest() };
      }

      if (transcript === "failed") openai.failTranscription(itemId);
    },
    call(tool) {
      const reply = producing();

      if (restarted || reply === undefined) return;
      const sentBefore = sim.commands().length;
      const before = phase();
      const callId = openai.call(reply.responseId, tool);
      calls.push({ ...moment(sentBefore), callId, phase: before });
    },
    failure() {
      if (!restarted) feedRealtime(sim, realtimeRecorded.sideLost());
    },
    connectionLost() {
      if (!restarted) feedRealtime(sim, realtimeRecorded.sessionClosed());
    },
    restart(downtimeMs) {
      openai.forget();
      openai.loseSide();
      restarted = true;
      sim.restart(downtimeMs);
    },
    speaks: (command) => command.driver === "side" && command.event.type === "response.create",
    stops: stopsTheAgent,
    interruption: () => ({
      setting: interruption,
      speech,
      cuts,
      interruptingSessions: sim.commands().filter(interrupting).length,
    }),
    fed: () => [...fed],
    toolCalls: {
      calls,
      automaticReplies,
      asksForReply: (command) =>
        command.driver === "side" && command.event.type === "response.create",
      answers: (command) =>
        command.driver === "side" && command.event.type === "conversation.item.create"
          ? command.event.item.call_id
          : null,
    },
  };
}

type ExecutionName = "Realtime";

export type Pairing = Readonly<{
  execution: ExecutionName;
  design: string;
  run(history: History): Trace;
}>;

/** What the plan says of a Run's closing: how long it may last, and whether it says a farewell. */
type ClosingPlan = Readonly<{ capMs: number; farewell: boolean }>;

function pairingsOf<State, Input, Timer>(
  name: string,
  design: Design<State, Input, Timer>,
  input: DesignInput,
  closing: ClosingPlan,
  interruption: Interruption = "not_allowed",
): readonly Pairing[] {
  return [
    {
      execution: "Realtime",
      design: name,
      run: (history) =>
        record(realtimeWorld(design, input, interruption, history.hangUp), history, closing),
    },
  ];
}

/** The closing cap when the input sets none: 45 s, as the plan's defaults say. */
const defaultClosingCapMs = 45_000;

/**
 * Every design on every execution the catalog pairs it with: provider-led without a farewell, on
 * its default closing cap, and with a farewell, on a short one, each with interruption not
 * allowed, as a Run that sets none; and with a farewell, interruption allowed.
 */
export const pairings: readonly Pairing[] = [
  ...pairingsOf("Provider-led without farewell", providerLedDesign, shortened(withoutFarewell), {
    capMs: defaultClosingCapMs,
    farewell: false,
  }),
  ...pairingsOf("Provider-led with farewell", providerLedDesign, shortened(withFarewell, 8_000), {
    capMs: 8_000,
    farewell: true,
  }),
  ...pairingsOf(
    "Provider-led with farewell, interruption allowed",
    providerLedDesign,
    shortened(withFarewell, 8_000),
    { capMs: 8_000, farewell: true },
    "allowed",
  ),
];

// Running a history and keeping its trace

type PassRecord = Readonly<{
  /** The stored state the pass started from: the last pass's, or the store after a restart. */
  before: Stored;
  pass: SimulatedPass<unknown>;
  /** Whether one of the pass's commands asks for speech. */
  spoke: boolean;
  /** Whether one of the pass's commands cuts the agent. */
  stopped: boolean;
}>;

/** Realtime only: the tool calls, where replies started, and where each call was answered. */
type ToolCallLog = Readonly<{
  calls: readonly ToolCallSeen[];
  /** When each reply started, in order. */
  replies: readonly Moment[];
  answers: readonly Readonly<{ callId: string; index: number }>[];
}>;

/** Whether `later` happened after `earlier`. */
function after(later: Moment, earlier: Moment): boolean {
  return (
    later.sentBefore > earlier.sentBefore ||
    (later.sentBefore === earlier.sentBefore && later.order > earlier.order)
  );
}

type RestartRecord = Readonly<{
  /** The number of passes before the restart. */
  passIndex: number;
  /** What the restarted Runtime reads: the last write. */
  stored: Stored;
}>;

type Trace = Readonly<{
  passes: readonly PassRecord[];
  restarts: readonly RestartRecord[];
  deliveries: readonly DeliveredResult[];
  final: Stored;
  /** Whether the Run was still active after the history wound down: it did not end. */
  stuck: boolean;
  /** An exception the core or the world threw, if any. */
  thrown: string | null;
  toolCalls: ToolCallLog | null;
  interruption: InterruptionLog | null;
  closing: ClosingPlan;
  /** The variants of the raw messages the world fed, as the coverage table names them. */
  fed: readonly string[];
}>;

const windDownLimit = 200;

/** The phases in which the Run is still running. */
const active: readonly Phase[] = ["starting", "live", "closing"];

function toolCallLog<Command>(
  watch: ToolCallWatch<Command>,
  commands: readonly Command[],
): ToolCallLog {
  return {
    calls: watch.calls,
    // A reply asked for by a command starts when it is sent: after all that happened before.
    replies: [
      ...commands.flatMap((command, index) =>
        watch.asksForReply(command) ? [{ sentBefore: index, order: Infinity }] : [],
      ),
      ...watch.automaticReplies,
    ].sort((left, right) => (after(left, right) ? 1 : after(right, left) ? -1 : 0)),
    answers: commands.flatMap((command, index) => {
      const callId = watch.answers(command);

      return callId === null ? [] : [{ callId, index }];
    }),
  };
}

function record<Command>(world: World<Command>, history: History, closing: ClosingPlan): Trace {
  const sim = world.host;
  const passes: PassRecord[] = [];
  const restarts: RestartRecord[] = [];
  let before = sim.stored();
  let seen = 0;
  let outcomesSent = 0;
  let thrown: string | null = null;

  const flush = () => {
    for (const pass of sim.passes().slice(seen)) {
      const sends = (what: (command: Command) => boolean) =>
        pass.outputs.some((output) => output.kind === "command" && what(output.command));

      passes.push({
        before,
        pass,
        spoke: sends((command) => world.speaks(command)),
        stopped: sends((command) => world.stops(command)),
      });
      before = pass.stored;
    }

    seen = sim.passes().length;
  };

  const send = (event: OutsideEvent) => {
    sim.send(event);
  };

  const awaitingDelivery = () => sim.deliveries().length > outcomesSent;

  const deliver = (outcome: DeliveryOutcome) => {
    outcomesSent = sim.deliveries().length;
    send({ source: "runtime", kind: "delivery_outcome", attempt: outcomesSent, outcome });
  };

  const advance = () => {
    const due = world.nextDue();

    if (due !== null) sim.advance(Math.max(0, due - sim.now()));
  };

  const act = (action: Action) => {
    switch (action.kind) {
      case "connect":
        return world.connect();
      case "audio_ready":
        return send({ source: "browser", kind: "browser_audio_ready" });
      case "provider":
        return world.provider();
      case "produce":
        return world.produce();
      case "finish":
        return world.finish();
      case "play":
        return world.play();
      case "speech":
        return world.speech(action.cut);
      case "turn_end":
        return world.turnEnd(action.transcript);
      case "call":
        return world.call(action.tool);
      case "item_added":
        return world.itemAdded();
      case "abandon":
        return world.abandon(action.status);
      case "side_error":
        return world.sideError();
      case "stop":
        return send({ source: "browser", kind: "stop", cause: "participant_stopped" });
      case "presence":
        return sim.presence(
          action.report === "silent" ? null : { mediaPresent: action.report === "present" },
        );
      case "failure":
        return world.failure();
      case "connection_lost":
        return world.connectionLost();
      case "advance":
        return advance();
      case "restart":
        flush();
        // The attempt in flight is lost with the Runtime; the restart delivers again (D27).
        outcomesSent = sim.deliveries().length;
        restarts.push({ passIndex: passes.length, stored: sim.stored() });
        before = sim.stored();

        return world.restart(action.downtimeMs);
      case "delivery":
        return awaitingDelivery() ? deliver(action.outcome) : undefined;
    }
  };

  let stuck = false;

  try {
    const opening = Match.value(history.opening).pipe(
      Match.when("none", (): readonly Action[] => []),
      Match.when("connected", (): readonly Action[] => [{ kind: "connect" }]),
      Match.orElse((): readonly Action[] => [
        { kind: "connect" },
        { kind: "audio_ready" },
        { kind: "provider" },
      ]),
    );

    for (const action of [...opening, ...history.actions]) {
      act(action);
      flush();
    }

    // Winding down: the history's ending acts once, now or once the Run is closing; otherwise
    // the providers answer and play what they were asked for, the clock runs, and every delivery
    // attempt is answered, until nothing is left to happen.
    let settled = 0;
    let endingDone = history.ending.act === "none";

    for (let round = 0; ; round += 1) {
      if (round === windDownLimit) {
        stuck = true;
        break;
      }

      const count = sim.passes().length;
      const phase = world.phase();

      if (
        !endingDone &&
        active.includes(phase) &&
        (history.ending.at === "now" || phase === "closing")
      ) {
        endingDone = true;
        act(
          history.ending.act === "restart"
            ? { kind: "restart", downtimeMs: 0 }
            : { kind: history.ending.act === "stop" ? "stop" : "failure" },
        );
        flush();
        continue;
      }

      world.provider();
      world.produce();
      world.finish();
      world.play();

      if (awaitingDelivery()) {
        deliver(history.settle[settled] ?? "temporary_failure");
        settled += 1;
      } else if (sim.passes().length === count) {
        if (world.nextDue() === null) break;
        advance();
      }

      flush();
    }

    stuck ||= ["starting", "live", "closing", "ending"].includes(world.phase());
  } catch (error) {
    thrown = error instanceof Error ? (error.stack ?? error.message) : String(error);
  }

  flush();

  return {
    passes,
    restarts,
    deliveries: sim.deliveries(),
    final: sim.stored(),
    stuck,
    thrown,
    toolCalls: world.toolCalls === null ? null : toolCallLog(world.toolCalls, sim.commands()),
    interruption: world.interruption(),
    closing,
    fed: world.fed(),
  };
}

// The invariants the plan states, checked over a trace

export type Invariant = Readonly<{
  /** The identifiers it proves, as its tests are named. */
  ids: string;
  /** Only for these executions; every execution when absent. */
  executions?: readonly ExecutionName[];
  /** What is wrong with the trace, or null. */
  check(trace: Trace): string | null;
}>;

const json = (
  value: Stored | DeliveredResult | TranscriptEntry | readonly string[] | string | undefined,
) => JSON.stringify(value);

type AgentEntry = Extract<TranscriptEntry, { role: "agent" }>;
type ParticipantEntry = Extract<TranscriptEntry, { role: "participant" }>;

/** The Record's entry of an agent output, if it has one. */
function agentEntry(stored: Stored, outputId: string): AgentEntry | undefined {
  return stored.record.transcript
    .flatMap((entry) => (entry.role === "agent" ? [entry] : []))
    .find((entry) => entry.outputId === outputId);
}

/** The Record's entry of a participant commit, if it has one. */
function participantEntry(stored: Stored, commitId: string): ParticipantEntry | undefined {
  return participantEntries(stored).find((entry) => entry.commitId === commitId);
}

function participantEntries(stored: Stored): readonly ParticipantEntry[] {
  return stored.record.transcript.flatMap((entry) => (entry.role === "participant" ? [entry] : []));
}

/** The Record's entry of the output a reply produced words for, if its words reached it. */
function replyEntry(stored: Stored, responseId: string): AgentEntry | undefined {
  const outputId = stored.record.replies.find(({ replyId }) => replyId === responseId)?.outputId;

  return outputId === undefined ? undefined : agentEntry(stored, outputId);
}

/** The plan's phases, in their order (D23). */
const planPhases: readonly Phase[] = [
  "starting",
  "live",
  "closing",
  "ending",
  "ended",
  "delivered",
];

const phaseIndex = (phase: Phase) => planPhases.indexOf(phase);

function firstFailure<Item>(
  items: readonly Item[],
  failure: (item: Item, index: number) => string | null,
): string | null {
  for (const [index, item] of items.entries()) {
    const found = failure(item, index);

    if (found !== null) return found;
  }

  return null;
}

function passName(record: PassRecord, index: number): string {
  return `pass ${String(index)} (${String(record.pass.report.event)} at ${String(record.pass.at)} ms)`;
}

export const invariants: readonly Invariant[] = [
  {
    ids: "D12 · R8",
    check: (trace) =>
      firstFailure(trace.passes, (record, index) => {
        const { before, pass } = record;
        const end = pass.stored.lifecycle.end;
        const phase = pass.stored.lifecycle.phase;
        const where = passName(record, index);

        if (phase === "starting" || phase === "live")
          return end === null ? null : `${where}: an end is set while ${phase}`;

        if (end === null) return `${where}: no end is set in ${phase}`;

        if (!isRuntimeEndReason(end.reason))
          return `${where}: ${String(end.reason)} is not one of the delivered end reasons`;

        if (!runtimeTerminalOutcomes.some((outcome) => outcome === end.outcome))
          return `${where}: ${String(end.outcome)} is not one of the delivered outcomes`;
        const first = before.lifecycle.end;

        if (first !== null && (first.reason !== end.reason || first.outcome !== end.outcome))
          return `${where}: the end changed from ${first.outcome}/${first.reason} to ${end.outcome}/${end.reason}`;

        return firstFailure(pass.outputs, (output) =>
          output.kind === "delivery" &&
          (output.result.outcome !== end.outcome || output.result.endReason !== end.reason)
            ? `${where}: delivered ${output.result.outcome}/${output.result.endReason} for a Run that ended ${end.outcome}/${end.reason}`
            : null,
        );
      }),
  },
  {
    ids: "D23",
    check: (trace) =>
      firstFailure(trace.passes, (record, index) => {
        const from = record.before.lifecycle.phase;
        const to = record.pass.stored.lifecycle.phase;

        if (phaseIndex(to) === -1) return `${passName(record, index)}: ${to} is not a phase`;

        return phaseIndex(to) < phaseIndex(from)
          ? `${passName(record, index)}: the phase went back from ${from} to ${to}`
          : null;
      }),
  },
  {
    ids: "D14 · D21",
    check: (trace) =>
      firstFailure(trace.restarts, (restart) => {
        const record = trace.passes[restart.passIndex];

        if (record === undefined) return "a restart ran no pass";

        if (record.pass.report.event !== "restart")
          return `the first pass after a restart handled ${String(record.pass.report.event)}`;
        const phaseBefore = restart.stored.lifecycle.phase;
        const after = record.pass.stored.lifecycle;

        if (active.includes(after.phase))
          return `a restart in ${phaseBefore} left the Run ${after.phase}`;

        if (
          (phaseBefore === "starting" || phaseBefore === "live") &&
          after.end?.reason !== "runtime_failed"
        )
          return `a restart in ${phaseBefore} ended the Run as ${String(after.end?.reason)}`;

        if (phaseBefore === "closing" && after.end?.reason !== restart.stored.lifecycle.end?.reason)
          return `a restart in closing changed the reason to ${String(after.end?.reason)}`;

        return firstFailure(trace.passes.slice(restart.passIndex), (later, offset) => {
          const where = passName(later, restart.passIndex + offset);

          if (later.pass.report.stages.includes("S2"))
            return `${where}: the Design ran after a restart`;

          return later.spoke ? `${where}: speech was asked for after a restart` : null;
        });
      }),
  },
  {
    ids: "X4",
    executions: ["Realtime"],
    check: (trace) => {
      const log = trace.toolCalls;

      if (log === null) return null;

      return firstFailure(log.calls, (call) => {
        if (call.phase !== "live" && call.phase !== "closing") return null;
        const next = log.replies.find((reply) => after(reply, call));

        if (next === undefined) return null;
        const answer = log.answers.find(({ callId }) => callId === call.callId);

        return answer !== undefined && answer.index < next.sentBefore
          ? null
          : `${call.callId}, made while ${call.phase}, was not answered before the next reply, which started after ${String(next.sentBefore)} commands`;
      });
    },
  },
  {
    ids: "D26",
    check: (trace) =>
      firstFailure(trace.passes, (record, index) => {
        const timers = record.pass.stored.lifecycle.timers;
        const ids = timers.map(({ id }) => id);

        if (new Set(ids).size !== ids.length)
          return `${passName(record, index)}: timers ${ids.join(", ")} are armed`;

        return firstFailure(timers, ({ id, body }) =>
          id === body._tag ? null : `${passName(record, index)}: timer ${id} holds ${body._tag}`,
        );
      }),
  },
  {
    ids: "R2",
    check: (trace) =>
      firstFailure(trace.passes, (record, index) => {
        const { before, pass } = record;
        const changed = json(before) !== json(pass.stored);
        const writes = pass.outputs.filter((output) => output.kind === "write");
        const where = passName(record, index);

        if (!changed)
          return writes.length === 0 ? null : `${where}: wrote without changing stored state`;

        if (writes.length !== 1)
          return `${where}: changed stored state with ${String(writes.length)} writes`;

        if (pass.outputs[0]?.kind !== "write") return `${where}: sent something before its write`;
        const [write] = writes;

        return write?.kind === "write" && json(write.stored) === json(pass.stored)
          ? null
          : `${where}: wrote something other than the stored state it left`;
      }),
  },
  {
    ids: "D27",
    check: (trace) => {
      const limitMs = 30_000;
      const [first] = trace.deliveries;
      const changed = trace.deliveries.find((result) => json(result) !== json(first));

      if (changed !== undefined) return "a later delivery differs from the frozen result";

      const late = firstFailure(trace.passes, (record, index) => {
        const delivery = record.pass.stored.lifecycle.delivery;
        const sent = record.pass.outputs.some((output) => output.kind === "delivery");

        return sent && delivery !== null && record.pass.at >= delivery.frozenAt + limitMs
          ? `${passName(record, index)}: delivered ${String(record.pass.at - delivery.frozenAt)} ms after the result froze`
          : null;
      });

      if (late !== null) return late;

      if (trace.stuck) return `the Run never ended: it is ${trace.final.lifecycle.phase}`;
      const delivery = trace.final.lifecycle.delivery;

      if (delivery === null || delivery.status === "pending")
        return `delivery is ${String(delivery?.status ?? "not started")} after every attempt was answered`;

      const settledBy = trace.passes.find(
        ({ pass }) => (pass.stored.lifecycle.delivery?.status ?? "pending") !== "pending",
      );

      if (settledBy === undefined) return "no pass settled the delivery";

      // A Runtime that was down at the limit settles it when it runs again, at once.
      const firstAfterLimit = trace.passes.find(
        ({ pass }) => pass.at >= delivery.frozenAt + limitMs,
      );

      return settledBy.pass.at <= delivery.frozenAt + limitMs ||
        settledBy.pass.at === firstAfterLimit?.pass.at
        ? null
        : `delivery settled ${String(settledBy.pass.at - delivery.frozenAt)} ms after the result froze`;
    },
  },
  {
    ids: "Invariant 8 · D9",
    executions: ["Realtime"],
    check: (trace) => {
      const log = trace.interruption;

      if (log === null) return null;

      if (log.interruptingSessions > 0)
        return `the Runtime let OpenAI's turn detection interrupt a reply in ${String(log.interruptingSessions)} of the sessions it set`;
      const final = trace.final;
      const overAgent = log.speech.filter(({ phase, over }) => phase === "live" && over);

      if (log.setting === "allowed") {
        const ignored = participantEntries(final).find((entry) => entry.ignored);

        if (ignored !== undefined)
          return `interruption is allowed, yet ${ignored.commitId} was filed ignored`;

        // Speech over the agent has the Runtime cut the output playing, at once.
        return firstFailure(overAgent, ({ itemId, playing, stopped }) => {
          if (playing === null) return null;
          const allowed = `interruption is allowed, yet ${itemId}, spoken over ${playing} while live,`;

          if (!stopped) return `${allowed} had the Runtime cut nothing`;

          return replyEntry(final, playing)?.cut === true
            ? null
            : `${allowed} left it uncut in the Record`;
        });
      }

      // Not allowed: the Runtime never cuts the agent for speech over it.
      const cutForSpeech = firstFailure(trace.passes, (record, index) =>
        record.pass.report.event === "participant_started_speaking" && record.stopped
          ? `${passName(record, index)}: interruption is not allowed, yet the Runtime cut the agent when speech started`
          : null,
      );

      if (cutForSpeech !== null) return cutForSpeech;

      // Speech over the agent, leaked past the browser's microphone, counts as no turn.
      return firstFailure(overAgent, ({ itemId, answeredBy }) => {
        const leaked = `${itemId}, spoken over the agent while live with interruption not allowed`;

        if (participantEntry(final, itemId)?.ignored === false)
          return `${leaked}, was filed as a participant turn`;

        const heardBy = trace.passes.findIndex(
          ({ before, pass }) =>
            pass.report.stages.includes("S2") &&
            json(participantEntry(before, itemId)) !== json(participantEntry(pass.stored, itemId)),
        );

        const heard = trace.passes[heardBy];

        if (heard !== undefined) return `${passName(heard, heardBy)}: the Design heard ${leaked}`;

        return answeredBy !== null && replyEntry(final, answeredBy) !== undefined
          ? `${leaked}, was answered: ${answeredBy}, the reply OpenAI started at its end, was heard`
          : null;
      });
    },
  },
  {
    ids: "Invariant 8 · X3",
    executions: ["Realtime"],
    check: (trace) =>
      firstFailure(trace.interruption?.cuts ?? [], ({ responseId, phase, text, runtimeFirst }) => {
        // A cut that only follows the Runtime's own, or comes once Ending stops what plays, is not
        // OpenAI cutting the reply on its own.
        if (runtimeFirst || (phase !== "live" && phase !== "closing")) return null;
        const entry = replyEntry(trace.final, responseId);
        const what = `OpenAI cut ${responseId} on its own while ${phase}`;

        if (entry === undefined) return `${what}, and the Record has no entry for it`;

        if (!entry.cut) return `${what}, yet the Record does not mark it cut`;

        return entry.text === text
          ? null
          : `${what}, yet the Record keeps ${json(entry.text)}, not the ${json(text)} it had produced then`;
      }),
  },
  {
    ids: "D5 · D18",
    check: (trace) => {
      const entered = trace.passes.findIndex(
        ({ pass }) => pass.stored.lifecycle.phase === "closing",
      );

      const start = trace.passes[entered];

      if (start === undefined) return null;

      /** Whether the fake OpenAI cut the output's reply on its own, before the Runtime cut it. */
      const cutByOpenAi = (stored: Stored, outputId: string) =>
        (trace.interruption?.cuts ?? []).some(
          ({ responseId, runtimeFirst }) =>
            !runtimeFirst && replyEntry(stored, responseId)?.outputId === outputId,
        );

      let asked = 0;
      let index = entered;

      for (; index < trace.passes.length; index += 1) {
        const record = trace.passes[index];

        if (record === undefined || record.pass.stored.lifecycle.phase !== "closing") break;

        if (record.spoke) asked += 1;

        // No closing cuts the agent; only OpenAI may, on its own. The witnesses are the fake
        // OpenAI's log of its own cuts and the pass's commands, not how the core classed the pass.
        const cut = record.pass.stored.record.transcript.find(
          (entry) =>
            entry.role === "agent" &&
            entry.cut &&
            agentEntry(record.before, entry.outputId)?.cut !== true &&
            (record.stopped || !cutByOpenAi(record.pass.stored, entry.outputId)),
        );

        if (cut?.role === "agent")
          return record.stopped
            ? `${passName(record, index)}: the closing cut ${cut.outputId}`
            : `${passName(record, index)}: ${cut.outputId} was filed cut while closing, yet OpenAI did not cut it on its own`;
      }

      if (trace.closing.farewell ? asked > 1 : asked > 0)
        return `the closing asked for a reply ${String(asked)} times ${trace.closing.farewell ? "for its one farewell" : "without a farewell"}`;
      const left = trace.passes[index];

      if (left === undefined)
        return `the closing that began at ${String(start.pass.at)} ms never ended`;
      const tookMs = left.pass.at - start.pass.at;

      // A Runtime that was down at the cap ends the closing when it runs again, at once (D14).
      return tookMs <= trace.closing.capMs || left.pass.report.event === "restart"
        ? null
        : `${passName(left, index)}: the closing ended ${String(tookMs)} ms after it began, past its ${String(trace.closing.capMs)} ms cap`;
    },
  },
];

/**
 * The variants of the raw messages fed over the seeded runs of generated histories on the
 * pairing, as the coverage table names them: the same histories `falsify` checks.
 */
export function fedVariants(
  pairing: Pairing,
  options: Readonly<{ runs: number; seed: number }>,
  generated: Arbitrary.Arbitrary<History> = histories,
): Effect.Effect<ReadonlySet<string>> {
  const fed = new Set<string>();

  return Arbitrary.checkEffect(
    generated,
    (history) => {
      for (const variant of pairing.run(history).fed) fed.add(variant);

      return true;
    },
    { runs: options.runs, seed: options.seed, size: 40 },
  ).pipe(Effect.as(fed));
}

/** Generated histories with every action of one kind removed: what feeds a message is gone. */
export function historiesWithout(kind: Action["kind"]): Arbitrary.Arbitrary<History> {
  return Arbitrary.map(histories, (history) => ({
    ...history,
    actions: history.actions.filter((action) => action.kind !== kind),
  }));
}

/** What is wrong with the history under the invariant on this pairing, or null. */
function violation(pairing: Pairing, invariant: Invariant, history: History): string | null {
  const trace = pairing.run(history);

  if (trace.thrown !== null) return `the history threw: ${trace.thrown}`;

  return invariant.check(trace);
}

/**
 * Checks the invariant over generated histories on the pairing; succeeds with the failure, with
 * the shrunk history and what is wrong with it, or with null. Runs are seeded, so a failure
 * reproduces.
 */
export function falsify(
  pairing: Pairing,
  invariant: Invariant,
  options: Readonly<{ runs: number; seed: number }>,
): Effect.Effect<string | null> {
  return Arbitrary.checkEffect(
    histories,
    (history) => violation(pairing, invariant, history) === null,
    { runs: options.runs, seed: options.seed, size: 40, maxShrinks: 400 },
  ).pipe(Effect.map((result) => failureOf(pairing, invariant, result)));
}

function failureOf(
  pairing: Pairing,
  invariant: Invariant,
  result: Arbitrary.CheckResult<History, never>,
): string | null {
  return Match.valueTags(result, {
    Passed: () => null,
    Falsified: (falsified) => {
      const shrunk = falsified.shrunkInput;

      return [
        `${pairing.execution} · ${pairing.design}: ${String(violation(pairing, invariant, shrunk))}`,
        `opening: ${shrunk.opening}`,
        `actions: ${json(shrunk.actions.map((action) => describe(action)))}`,
        `ending: ${shrunk.ending.act} ${shrunk.ending.at === "now" ? "now" : "once closing"}`,
        `delivery outcomes while winding down: ${json(shrunk.settle)}`,
        `hang-ups answered: ${shrunk.hangUp}`,
        `replay: ${falsified.replay}`,
      ].join("\n");
    },
    Exhausted: (other) => Arbitrary.formatCheckFailure(other) ?? other._tag,
    ReplayMismatch: (other) => Arbitrary.formatCheckFailure(other) ?? other._tag,
  });
}

function describe(action: Action): string {
  const { kind, ...details } = action;
  const values = Object.values(details).map(String);

  return values.length === 0 ? kind : `${kind}(${values.join(", ")})`;
}
