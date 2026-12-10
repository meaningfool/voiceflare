/**
 * Test support: OpenAI Realtime's world for the property-based oracle (`runner.testing.ts`). Its
 * histories feed what the Realtime drivers deliver, through the fake OpenAI
 * (`../realtime.testing.ts`), and its own invariants judge what only Realtime has: tool calls
 * answered before the next reply, OpenAI's own interruption and cuts (Invariant 8), and an
 * Ending that runs to its cutoff only while OpenAI still owes it something.
 *
 * The world delivers what OpenAI could: a reply's words only while it is being produced, its audio
 * played only once it has been produced, a call only from a reply still being produced, nothing on
 * the side connection before the call connects or once that connection is lost, and nothing from
 * the lost session after a restart. A command reaches OpenAI when the history has it answer, except
 * that by a turn's end every output clear sent before has reached it, since a clear clears whatever
 * plays when it arrives and a turn takes longer than a command's way; and speech a commit already
 * took goes on as a new item, as OpenAI commits each item once. OpenAI also acts on its own: it
 * adds a reply's audio item to its response, ends a reply without completing it, fails a
 * transcription, raises an error on the side connection without closing it, and, as its WebRTC call
 * does even with `interrupt_response` off, cuts the reply playing when it hears speech (#10). Once
 * the side connection is lost, every command still to be answered on it comes back unavailable, as
 * the side driver reports a command it cannot send. OpenAI answers the same way all along a
 * history: its call answers every hang-up the same way (most hang up, others refuse, leave it
 * unknown or time out, as the call driver reports them), and one history in six refuses every
 * session update that closes OpenAI's input with an error. Every message type the Realtime drivers
 * deliver is in a coverage table the compiler holds to `RealtimeRaw` (`../histories.typecheck.ts`),
 * with what feeds it, and the histories must feed each of its variants at least once.
 *
 * Every design runs with interruption not allowed, and one also with it allowed, so Invariant 8
 * is checked both ways. Inputs are the Runtime's own samples, whose wording no model receives,
 * with shorter durations so generated clock advances reach them. For Invariant 8 the expected
 * values come from what the fake OpenAI says was speaking or cut when the participant spoke; for
 * Ending's cutoff, from what it says it answered and still owed when the cutoff came.
 *
 * Piece: run (test support)
 * Implements: none
 */
import { Arbitrary, Schema } from "effect";
import type { DesignInput } from "../../catalog.ts";
import type { Design } from "../../designs/api/design.ts";
import { withFarewell, withoutFarewell } from "../../designs/api/inputSamples.testing.ts";
import { providerLedDesign } from "../../designs/providerLed/design.ts";
import type { Interruption } from "../../executions/contract/interruption.ts";
import type { ResponseStatus } from "../../executions/realtime/fakeDrivers.testing.ts";
import type { RealtimeCommand, RealtimeRaw } from "../../executions/realtime/messages.ts";
import type { Phase } from "../../lifecycle/phases.ts";
import { nextDueAt } from "../clock.ts";
import {
  fakeOpenAi,
  feed as feedRealtime,
  label,
  onRealtime,
  recorded as realtimeRecorded,
  type AnsweredCommand,
  type CommittedItem,
  type HangupAnswer,
  type ProviderCut,
  type RealtimeSimulation,
} from "../realtime.testing.ts";
import {
  defaultClosingCapMs,
  firstFailure,
  histories,
  json,
  lifecycle,
  participantEntries,
  participantEntry,
  passName,
  pick,
  record,
  replyEntry,
  shortened,
  type Action,
  type ClosingPlan,
  type Coverage,
  type Invariant,
  type Pairing,
  type ProviderCutSeen,
  type Weighted,
  type World,
} from "./runner.testing.ts";

// Actions

type ToolName = "finish" | "unknown_tool";

type TranscriptOutcome = "completed" | "failed" | "none";

/** What a history does on Realtime besides the lifecycle's actions. */
type RealtimeAction =
  /** OpenAI's call connects. */
  | Readonly<{ kind: "connect" }>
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
  /** The reply being produced calls a tool. */
  | Readonly<{ kind: "call"; tool: ToolName }>
  /** The side connection is lost. */
  | Readonly<{ kind: "failure" }>
  /** OpenAI closes the session. */
  | Readonly<{ kind: "connection_lost" }>;

const tools: readonly ToolName[] = ["finish", "unknown_tool"];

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

/** How OpenAI's call answers a hang-up when it does not hang up: refused, unknown, timed out. */
const unansweredHangUps: readonly HangupAnswer[] = ["failed", "uncertain", "timed_out"];

/** How often each action is generated on Realtime, lifecycle's included, out of the total. */
const weighted: readonly Weighted<Action<RealtimeAction>>[] = [
  [16, () => ({ kind: "provider" })],
  [3, () => ({ kind: "connect" })],
  [3, lifecycle.audioReady],
  [12, () => ({ kind: "produce" })],
  [9, () => ({ kind: "finish" })],
  [11, () => ({ kind: "play" })],
  [8, (arg) => ({ kind: "speech", cut: pick(speechCuts, arg) })],
  [9, (arg) => ({ kind: "turn_end", transcript: pick(transcriptOutcomes, arg) })],
  [9, (arg) => ({ kind: "call", tool: pick(tools, arg) })],
  [9, lifecycle.advance],
  [3, lifecycle.presence],
  [1, lifecycle.stop],
  [1, () => ({ kind: "failure" })],
  [1, () => ({ kind: "connection_lost" })],
  [1, lifecycle.restart],
  [2, lifecycle.delivery],
  [4, () => ({ kind: "item_added" })],
  [2, (arg) => ({ kind: "abandon", status: pick(unfinished, arg) })],
  [1, () => ({ kind: "side_error" })],
];

/**
 * How OpenAI answers a history all along: how its call answers every hang-up, and whether it
 * refuses every session update that closes its input.
 */
type RealtimeAnswers = Readonly<{ hangUp: HangupAnswer; inputClosing: "acknowledged" | "refused" }>;

/** The error code with which OpenAI refuses a session update. */
const updateRefusal = "invalid_value";

const roll = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })));

/**
 * Histories on Realtime: OpenAI answers every hang-up of a history the same way, and one history
 * in six refuses every session update that closes its input.
 */
export const realtimeHistories = histories<RealtimeAction, RealtimeAnswers>({
  actions: weighted,
  answers: Arbitrary.all({
    hangUp: Arbitrary.map(roll, (hangUp): HangupAnswer =>
      hangUp < 3 ? "ok" : pick(unansweredHangUps, hangUp - 3),
    ),
    inputClosing: Arbitrary.map(roll, (refused) =>
      refused === 5 ? ("refused" as const) : ("acknowledged" as const),
    ),
  }),
  describeAnswers: ({ hangUp, inputClosing }) =>
    `hang-ups answered: ${hangUp}; session updates closing input: ${inputClosing}`,
});

// What the histories feed of each message the Realtime drivers deliver

/**
 * One entry per message type the Realtime drivers deliver: a type added to `RealtimeRaw` fails to
 * compile until the histories feed it or its entry says why they do not
 * (`histories.typecheck.ts`).
 */
export type RealtimeCoverage = { readonly [Type in RealtimeRaw["type"]]: Coverage };

export const realtimeCoverage: RealtimeCoverage = {
  "call.connected": { fedBy: "`connect`, and every opening but none" },
  "call.hung_up": {
    fedBy: "the fake's answer to a hang-up, as the history has it answer",
    variants: ["ok", "failed", "uncertain", "uncertain, timed out"],
  },
  "call.lost": { fedBy: "`failure`, and a history that ends with one" },
  "side.error": { fedBy: "`side_error`" },
  "side.unavailable": {
    fedBy: "the fake's answer to every side command after a restart or once the side is lost",
  },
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
    fedBy:
      "the fake's answer to a cancel of a reply no longer produced, to an empty commit, or to a session update closing input in a history that refuses them",
    variants: ["response_cancel_not_active", "input_audio_buffer_commit_empty", updateRefusal],
  },
};

/** A message's variant, as the coverage table names it. */
function variantOf(raw: RealtimeRaw): string {
  if (raw.type === "response.done") return `${raw.type} · ${raw.response.status}`;

  if (raw.type === "output_audio_buffer.cleared")
    return `${raw.type} · ${raw.response_id === null ? "unnamed" : "named"}`;

  if (raw.type === "call.hung_up")
    return `${raw.type} · ${raw.status}${raw.timedOut ? ", timed out" : ""}`;

  if (raw.type === "error") return `${raw.type} · ${raw.error.code}`;

  return raw.type;
}

// What the Realtime invariants read

/**
 * When something happened at the provider: the commands already sent then and, among what
 * happened between the same two commands, its order. A command at index `i` was sent after every
 * moment with `sentBefore <= i`.
 */
type Moment = Readonly<{ sentBefore: number; order: number }>;

/** Whether `later` happened after `earlier`. */
function after(later: Moment, earlier: Moment): boolean {
  return (
    later.sentBefore > earlier.sentBefore ||
    (later.sentBefore === earlier.sentBefore && later.order > earlier.order)
  );
}

/** A tool call the provider made, when, and the phase it found. */
type ToolCallSeen = Moment & Readonly<{ callId: string; phase: Phase }>;

/** The tool calls, where replies started, and where each call was answered. */
type ToolCallLog = Readonly<{
  calls: readonly ToolCallSeen[];
  /** When each reply started, in order. */
  replies: readonly Moment[];
  answers: readonly Readonly<{ callId: string; index: number }>[];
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
type CutSeen = ProviderCutSeen & Readonly<{ phase: Phase; text: string }>;

/** What Invariant 8 needs to know. */
type InterruptionLog = Readonly<{
  setting: Interruption;
  speech: readonly SpeechSeen[];
  cuts: readonly CutSeen[];
  /** How many sessions the Runtime set up or updated with OpenAI's turn detection interrupting. */
  interruptingSessions: number;
}>;

/**
 * What the fake OpenAI says it was sent, answered and owed: the witness of whether Ending still
 * waited for it.
 */
type AnswerLog = Readonly<{
  /** For each command sent, in order, the index of the pass that sent it: -1 at creation. */
  sentBy: readonly number[];
  /** Each command, as a short label. */
  labels: readonly string[];
  answered: readonly AnsweredCommand[];
  committed: readonly CommittedItem[];
  /** How many passes had run when OpenAI's side connection went, or null while it is up. */
  sideGoneAfter: number | null;
}>;

export type RealtimeObserved = Readonly<{
  toolCalls: ToolCallLog;
  interruption: InterruptionLog;
  answers: AnswerLog;
}>;

// The world: one design on Realtime, with the fake OpenAI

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

/** Whether the command asks for a reply. */
function asksForReply(command: RealtimeCommand): boolean {
  return command.driver === "side" && command.event.type === "response.create";
}

function realtimeWorld<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  input: DesignInput,
  interruption: Interruption,
  answers: RealtimeAnswers,
): World<RealtimeCommand, RealtimeAction, RealtimeObserved> {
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
  openai.answerHangUps(answers.hangUp);

  if (answers.inputClosing === "refused") openai.refuseInputClosing(updateRefusal);
  let connected = false;
  /** Whether the side connection was lost: it carries nothing more. */
  let lost = false;
  let restarted = false;
  /**
   * Whether OpenAI's side connection carries its events: from the call connected until it is
   * lost, and never from the session lost with a restart.
   */
  const sideOpen = () => connected && !lost && !restarted;
  let speaking: string | null = null;
  /** How OpenAI will cut the next reply that plays, which the participant waits to speak over. */
  let speechOver: ProviderCut | null = null;
  const calls: ToolCallSeen[] = [];
  /** When OpenAI created each reply it started on its own. */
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
        replyId: reply.responseId,
        phase: at,
        text: reply.text,
        runtimeFirst: stoppedByRuntime(reply.responseId, sent),
      });
  };

  const provider = () => {
    openai.answer();
  };

  const produce = () => {
    const reply = producing();

    if (!sideOpen() || reply === undefined) return;

    if (reply.audio === "none") audioFrom.set(reply.responseId, sim.commands().length);
    openai.speak(reply.responseId, ["<words> "]);

    // The participant waiting to speak over a reply does, as soon as one plays.
    if (speechOver !== null && speaking === null) {
      const cut = speechOver;
      speechOver = null;
      speaking = startSpeech();
      cutOnSpeech(cut);
    }
  };

  const finish = () => {
    const reply = producing();

    if (sideOpen() && reply !== undefined) openai.finish(reply.responseId);
  };

  const play = () => {
    const reply = openai
      .states()
      .find(({ generating, audio }) => !generating && audio === "playing");

    if (sideOpen() && reply !== undefined) openai.play(reply.responseId);
  };

  /**
   * The side connection is lost: it carries nothing more, and every command still to be answered
   * on it comes back unavailable, as the side driver reports a command it cannot send.
   */
  const failure = () => {
    if (lost || restarted) return;
    lost = true;
    openai.loseSide();
    feedRealtime(sim, realtimeRecorded.sideLost());
  };

  const act = (action: RealtimeAction): void => {
    switch (action.kind) {
      case "connect":
        if (connected || lost || restarted) return;
        connected = true;

        return feedRealtime(sim, realtimeRecorded.connected("call-1"));
      case "provider":
        return provider();
      case "produce":
        return produce();
      case "finish":
        return finish();
      case "play":
        return play();
      case "item_added": {
        const reply = producing();

        if (sideOpen() && reply !== undefined) openai.addItem(reply.responseId);

        return;
      }
      case "abandon": {
        const reply = producing();

        if (sideOpen() && reply !== undefined) openai.finish(reply.responseId, action.status);

        return;
      }
      case "side_error":
        if (sideOpen()) feedRealtime(sim, realtimeRecorded.sideError());

        return;
      case "speech":
        if (!sideOpen() || speaking !== null) return;

        // Speech OpenAI would cut a reply for starts over the next reply that plays, if none
        // plays.
        if (action.cut !== "none" && !openai.states().some(({ audio }) => audio === "playing")) {
          speechOver = action.cut;

          return;
        }

        speaking = startSpeech();

        if (action.cut !== "none") cutOnSpeech(action.cut);

        return;
      case "turn_end": {
        if (!sideOpen()) return;
        let itemId = speaking ?? startSpeech();
        speaking = null;
        // The participant stops a while after they started, longer than a command takes to reach
        // OpenAI: the output clears sent until then, which clear whatever plays when they arrive,
        // have arrived, so none clears a reply OpenAI starts at this end.
        openai.receiveClears();

        // Speech the Runtime's commit already took is over: the participant speaking on is a new
        // item, as OpenAI commits each item once.
        if (openai.committedItems().some((item) => item.itemId === itemId)) {
          itemId = startSpeech();
          openai.receiveClears();
        }

        const sentBefore = sim.commands().length;
        const replies = openai.states().length;
        const live = phase() === "live";
        openai.endTurn(itemId, action.transcript === "completed" ? "<answer>" : null);

        if (openai.states().length > replies) {
          automaticReplies.push(moment(sentBefore));
          const index = speech.findIndex((seen) => seen.itemId === itemId);
          const seen = speech[index];

          if (live && seen !== undefined) speech[index] = { ...seen, answeredBy: openai.latest() };
        }

        if (action.transcript === "failed") openai.failTranscription(itemId);

        return;
      }
      case "call": {
        const reply = producing();

        if (!sideOpen() || reply === undefined) return;
        const sentBefore = sim.commands().length;
        const before = phase();
        const callId = openai.call(reply.responseId, action.tool);
        calls.push({ ...moment(sentBefore), callId, phase: before });

        return;
      }
      case "failure":
        return failure();
      case "connection_lost":
        if (sideOpen()) feedRealtime(sim, realtimeRecorded.sessionClosed());
    }
  };

  /** The tool calls, where replies started, and where each call was answered. */
  const toolCalls = (): ToolCallLog => {
    const commands = sim.commands();

    return {
      calls,
      // A reply asked for by a command starts when it is sent: after all that happened before.
      replies: [
        ...commands.flatMap((command, index) =>
          asksForReply(command) ? [{ sentBefore: index, order: Infinity }] : [],
        ),
        ...automaticReplies,
      ].sort((left, right) => (after(left, right) ? 1 : after(right, left) ? -1 : 0)),
      answers: commands.flatMap((command, index) =>
        command.driver === "side" && command.event.type === "conversation.item.create"
          ? [{ callId: command.event.item.call_id, index }]
          : [],
      ),
    };
  };

  /** What the fake OpenAI says it was sent, answered and owed. */
  const answerLog = (): AnswerLog => {
    const fromPasses = sim.passes().flatMap((pass, index) => pass.commands.map(() => index));
    const atCreation = sim.commands().length - fromPasses.length;

    return {
      sentBy: [...Array.from({ length: atCreation }, () => -1), ...fromPasses],
      labels: sim.commands().map(label),
      answered: openai.answered(),
      committed: openai.committedItems(),
      sideGoneAfter: openai.sideGoneAfter(),
    };
  };

  return {
    host: sim,
    nextDue: () => nextDueAt(sim.run().memory.clock, sim.run().stored.lifecycle.timers),
    phase,
    opening: {
      connected: [{ kind: "connect" }],
      live: [{ kind: "connect" }, lifecycle.audioReady(), { kind: "provider" }],
    },
    act,
    fail: failure,
    carryOn() {
      provider();
      produce();
      finish();
      play();
    },
    restart(downtimeMs) {
      openai.forget();
      openai.loseSide();
      restarted = true;
      sim.restart(downtimeMs);
    },
    speaks: asksForReply,
    stops: stopsTheAgent,
    providerCuts: () => cuts,
    fed: () => [...fed],
    observed: () => ({
      toolCalls: toolCalls(),
      interruption: {
        setting: interruption,
        speech,
        cuts,
        interruptingSessions: sim.commands().filter(interrupting).length,
      },
      answers: answerLog(),
    }),
  };
}

// The invariants only Realtime has

/** How long Ending may wait for its operations: 10 s, as the plan's defaults say. */
const endingCutoffMs = 10_000;

/**
 * What the fake OpenAI still owed when the Run had run `passes` passes: the commands sent since
 * the Runtime last started that it had not answered, and the items it had committed whose
 * transcript it could still deliver, its side connection being up.
 */
function owed(
  log: AnswerLog,
  passes: number,
  since: number,
): Readonly<{ commands: readonly number[]; transcripts: readonly string[] }> {
  const answered = new Set(
    log.answered.filter(({ afterPasses }) => afterPasses <= passes).map(({ command }) => command),
  );
  const sideUp = log.sideGoneAfter === null || log.sideGoneAfter > passes;

  return {
    commands: log.sentBy.flatMap((pass, command) =>
      pass >= since && pass < passes && !answered.has(command) ? [command] : [],
    ),
    transcripts: sideUp
      ? log.committed.flatMap(({ itemId, afterPasses, transcribedAfter }) =>
          afterPasses <= passes && (transcribedAfter === null || transcribedAfter > passes)
            ? [itemId]
            : [],
        )
      : [],
  };
}

/**
 * The commands sent from pass `from` until pass `passes`, each with what the fake OpenAI answered
 * it, if it answered it before then.
 */
function answersTo(log: AnswerLog, from: number, passes: number): string {
  return log.sentBy
    .flatMap((pass, command) => {
      if (pass < from || pass >= passes) return [];
      const answer = log.answered.find(
        (candidate) => candidate.command === command && candidate.afterPasses <= passes,
      );

      return [
        `${String(log.labels[command])} → ${answer === undefined ? "unanswered" : answer.answer.join(", ") || "acted on silently"}`,
      ];
    })
    .join("; ");
}

/** The invariants of Realtime alone, by name. */
export const realtimeInvariants = {
  /** Every tool call while live or closing is answered before the next reply. */
  tool_calls_answered_before_reply: {
    check: (trace) => {
      const log = trace.observed.toolCalls;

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

  /**
   * Invariant 8 · with interruption allowed and not, no session lets OpenAI interrupt a reply;
   * not allowed, speech over the agent while live is no turn: the Runtime cuts nothing for it,
   * its commit is filed ignored, the Design never hears it and no reply to it is heard; allowed,
   * it counts and cuts the reply playing.
   */
  interruption_enforcement: {
    check: (trace) => {
      const log = trace.observed.interruption;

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

  /**
   * Invariant 8 · when OpenAI cuts the reply playing on its own while live or closing, as its
   * WebRTC call does on hearing speech, the Record marks that reply cut with the text it had
   * produced by then.
   */
  provider_cut_recorded: {
    check: (trace) =>
      firstFailure(trace.observed.interruption.cuts, ({ replyId, phase, text, runtimeFirst }) => {
        // A cut that only follows the Runtime's own, or comes once Ending stops what plays, is
        // not OpenAI cutting the reply on its own.
        if (runtimeFirst || (phase !== "live" && phase !== "closing")) return null;
        const entry = replyEntry(trace.final, replyId);
        const what = `OpenAI cut ${replyId} on its own while ${phase}`;

        if (entry === undefined) return `${what}, and the Record has no entry for it`;

        if (!entry.cut) return `${what}, yet the Record does not mark it cut`;

        return entry.text === text
          ? null
          : `${what}, yet the Record keeps ${json(entry.text)}, not the ${json(text)} it had produced then`;
      }),
  },

  /**
   * Ending runs to its 10 s cutoff only while OpenAI still owes it something: an answer to a
   * command the Runtime sent since it last started, or the transcript of an item it committed,
   * while its side connection can still carry one. The witness is what the fake OpenAI says it
   * answered and owed when the cutoff came; which of those waits Ending should have stopped
   * sooner, as for the last answer's words, is for the focused tests in `ending.test.ts`.
   */
  ending_waits_only_for_openai: {
    check: (trace) => {
      const started = trace.passes.findIndex(
        ({ pass }) => pass.stored.lifecycle.phase === "ending",
      );
      const start = trace.passes[started];
      const left = trace.passes.findIndex(
        ({ pass }, index) => index > started && pass.stored.lifecycle.phase !== "ending",
      );
      const end = trace.passes[left];

      // A Run that never ended is `delivery_settles_within_limit`'s to report.
      if (start === undefined || end === undefined) return null;

      // A Runtime that was down at the cutoff ends Ending when it runs again, at once.
      if (end.pass.at - start.pass.at < endingCutoffMs || end.pass.report.event === "restart")
        return null;
      const log = trace.observed.answers;
      const since = trace.restarts.findLast(({ passIndex }) => passIndex <= left)?.passIndex ?? -1;
      const waiting = owed(log, left, since);

      if (waiting.commands.length > 0 || waiting.transcripts.length > 0) return null;

      return `${passName(end, left)}: Ending, from ${passName(start, started)}, ran to its ${String(endingCutoffMs)} ms cutoff, yet OpenAI had answered every command since the Runtime last started and owed no transcript it could still deliver; Ending's commands and their answers: ${answersTo(log, started, left)}`;
    },
  },
} satisfies Readonly<Record<string, Invariant<RealtimeObserved>>>;

// Pairings: every design the catalog runs on Realtime

type RealtimePairing = Pairing<RealtimeAction, RealtimeAnswers, RealtimeObserved>;

function pairingOf<State, Input, Timer>(
  name: string,
  design: Design<State, Input, Timer>,
  input: DesignInput,
  closing: ClosingPlan,
  interruption: Interruption = "not_allowed",
): RealtimePairing {
  return {
    execution: "Realtime",
    design: name,
    run: (history) =>
      record(realtimeWorld(design, input, interruption, history.answers), history, closing),
  };
}

/**
 * Every design the catalog runs on Realtime: provider-led without a farewell, on its default
 * closing cap, and with a farewell, on a short one, each with interruption not allowed, as a Run
 * that sets none; and with a farewell, interruption allowed.
 */
export const realtimePairings: readonly RealtimePairing[] = [
  pairingOf("Provider-led without farewell", providerLedDesign, shortened(withoutFarewell), {
    capMs: defaultClosingCapMs,
    farewell: false,
  }),
  pairingOf("Provider-led with farewell", providerLedDesign, shortened(withFarewell, 8_000), {
    capMs: 8_000,
    farewell: true,
  }),
  pairingOf(
    "Provider-led with farewell, interruption allowed",
    providerLedDesign,
    shortened(withFarewell, 8_000),
    { capMs: 8_000, farewell: true },
    "allowed",
  ),
];
