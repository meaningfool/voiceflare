/**
 * Test support: Runs on the Realtime execution through the simulated host, fed with the Realtime
 * drivers' message sequences, and a fake OpenAI that answers the Performer's commands the way the
 * side connection does: it acknowledges session updates and keeps the session they set, creates the
 * replies asked for, starts a reply on its own at a turn's end when the session's turn detection
 * creates responses, cuts what plays when the participant starts speaking only when that turn
 * detection interrupts responses, cancels, clears what plays when a clear reaches it, commits each
 * item once and hangs up. It answers the commands when a test has it answer, or has the output
 * clears sent so far reach it. Once its side connection is gone, as after a restart, the side
 * driver answers every command it is given as unavailable; the call is still hung up. Replies
 * record the instructions and tools they started from. A test can also have it do what OpenAI does
 * on its own: add a reply's audio item to its response, end a reply without completing it, fail a
 * transcription, and cut the reply playing when it hears speech, as its WebRTC call does even with
 * `interrupt_response` off (#10), refuse a commit, a session update or every update that closes its
 * input, and answer hang-ups as refused, unknown or timed out. It keeps, as a witness, which
 * commands it answered and when, with the reply each output clear cut, the items it committed and
 * when their transcripts came, and when its side connection went. Inputs are the Runtime's own
 * samples, whose wording no model receives, or placeholders.
 *
 * Piece: run (test support)
 * Implements: none
 */
import type { DesignInput } from "../catalog.ts";
import type { Design } from "../designs/api/design.ts";
import { fakeDesign } from "../designs/api/fakeDesign.testing.ts";
import * as recorded from "../executions/realtime/fakeDrivers.testing.ts";
import type { ResponseStatus } from "../executions/realtime/fakeDrivers.testing.ts";
import type { ClientEvent, RealtimeCommand, RealtimeRaw } from "../executions/realtime/messages.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import { realtimeExecution } from "../executions/realtime/performer.ts";
import type { RealtimeSettings } from "../executions/realtime/state.ts";
import { repeated } from "./claims.testing.ts";
import { fakeInput } from "./scenario.testing.ts";
import { simulate, type Simulation } from "./simulation.testing.ts";

export { recorded };

/**
 * Realtime's settings when no setting chooses them, as the host prepares them
 * (`prepareTurnDetection`): semantic VAD, with low eagerness in place of medium (#1231), and no
 * interruption.
 */
export const defaultRealtimeSettings: RealtimeSettings = {
  turnDetection: { type: "semantic_vad", eagerness: "low" },
  interruption: "not_allowed",
};

export type RealtimeSimulation = Simulation<RealtimeRaw, RealtimeCommand>;

export function onRealtime<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  input: DesignInput,
  interruption: Interruption = "not_allowed",
  silenceLimitMs: number | null = null,
): RealtimeSimulation {
  const execution = realtimeExecution({ ...defaultRealtimeSettings, interruption });

  return simulate({ design, execution, input, silenceLimitMs, now: 0 });
}

/**
 * A Run on Realtime of the fake design (fakeDesign.testing.ts): steps that `next_question` moves
 * through, each move asking for a reply; the last one closes with the farewell `<farewell>`.
 */
export function onSteps(
  interruption: Interruption = "not_allowed",
  silenceLimitMs: number | null = null,
): RealtimeSimulation {
  return onRealtime(fakeDesign(), fakeInput(), interruption, silenceLimitMs);
}

export function feed(sim: RealtimeSimulation, ...sequences: readonly (readonly RealtimeRaw[])[]) {
  sim.raw(...sequences.flat());
}

/** The call connects and browser audio is ready: the Run goes live and the opening starts. */
export function goLive(sim: RealtimeSimulation): void {
  feed(sim, recorded.connected("call-1"));
  sim.send({ source: "browser", kind: "browser_audio_ready" });
}

/** The commands sent since `count`, as short labels: easier to read than whole commands. */
export function labelsSince(sim: RealtimeSimulation, count: number): readonly string[] {
  return sim.commands().slice(count).map(label);
}

/**
 * The writes from the Run's creation until its opening has played: each pass that changed the
 * Lifecycle or the Record writes, the opening's usage report when OpenAI creates it and when it
 * ends among them, and its first words.
 */
export const openingWrites = [
  "start",
  "execution_connected",
  "browser_audio_ready",
  "usage_reported",
  "output_words_produced",
  "usage_reported",
  "output_ended",
];

/**
 * The writes of a whole turn in an automatic step: the answer's item reports its usage when
 * committed and when transcribed, and the reply OpenAI starts at its end reports its own.
 */
export const turnWrites = [
  "participant_started_speaking",
  "usage_reported",
  "participant_turn_ended",
  ...repeated("usage_reported", 2),
  "participant_text_final",
];

/**
 * Ending's operations on the call, by their labels, once nothing plays: input closed and the last
 * answer committed, later input discarded, the call hung up.
 */
export const releaseCommands = [
  "update ending:settle_last_answer#1.turns: -, input closed",
  "commit ending:settle_last_answer#1",
  "clear input ending:discard_later_input#1",
  "hang up call-1",
];

export function label(command: RealtimeCommand): string {
  if (command.driver === "call")
    return command.op === "create" ? "call create" : `hang up ${command.callId ?? "pending call"}`;

  return clientLabel(command.event);
}

function clientLabel(event: ClientEvent): string {
  switch (event.type) {
    case "session.update": {
      const turns = event.session.audio.input.turn_detection;

      const replies =
        turns === null ? "input closed" : turns.create_response ? "automatic" : "held";

      const instructions = event.session.instructions;

      return `update ${event.event_id}: ${instructions ?? "-"}, ${replies}`;
    }

    case "response.create":
      return "instructions" in event.response
        ? `respond ${event.event_id}: ${event.response.instructions}`
        : `respond ${event.event_id}`;
    case "response.cancel":
      return `cancel ${event.response_id}`;
    case "conversation.item.create":
      return `answer ${event.item.call_id}`;
    case "conversation.item.delete":
      return `delete ${event.item_id}`;
    case "input_audio_buffer.commit":
      return `commit ${event.event_id}`;
    case "input_audio_buffer.clear":
      return `clear input ${event.event_id}`;
    case "output_audio_buffer.clear":
      return `clear output ${event.event_id}`;
  }
}

/** One reply the model gave or was asked for: what it started from. */
type ReplyStart = Readonly<{
  instructions: string;
  tools: readonly string[];
  /** Earlier tool calls the provider still waited an answer for when this reply started. */
  unansweredCalls: number;
}>;

type FakeReply = {
  readonly responseId: string;
  readonly instructions: string;
  readonly tools: readonly string[];
  readonly unansweredCalls: number;
  words: string[];
  generating: boolean;
  audio: "none" | "playing" | "stopped" | "cleared";
  /** The audio item OpenAI added to the reply's response, if it added one. */
  item: string | null;
};

/**
 * How OpenAI's WebRTC call reports cutting the reply playing when it hears speech: it clears the
 * audio, naming the response, and truncates the reply's item; it clears the audio without naming
 * the response; or it only truncates the item.
 */
export type ProviderCut = "cleared_and_truncated" | "cleared_unnamed" | "truncated";

/**
 * How OpenAI's call answers a hang-up, as the call driver reports it (`hangUpCall`): hung up,
 * refused, answered in a way that leaves it unknown, or not answered before the hang-up's
 * timeout.
 */
export type HangupAnswer = "ok" | "failed" | "uncertain" | "timed_out";

const hangupAnswers: Readonly<Record<HangupAnswer, readonly RealtimeRaw[]>> = {
  ok: recorded.hungUp("ok", false),
  failed: recorded.hungUp("failed", false),
  uncertain: recorded.hungUp("uncertain", false),
  timed_out: recorded.hungUp("uncertain", true),
};

/** A command the fake answered: its index among those sent, when, and what it answered. */
type AnsweredCommand = Readonly<{
  command: number;
  /** How many passes the Run had run when the fake answered it. */
  afterPasses: number;
  /** The types of the messages its answer fed the Run: none for a command acted on silently. */
  answer: readonly RealtimeRaw["type"][];
  /** The reply whose audio it cleared: an output clear that found one playing, or null. */
  cleared: string | null;
}>;

/** A participant item the fake committed, and when its transcript came, in the Run's passes. */
type CommittedItem = Readonly<{
  itemId: string;
  /** How many passes the Run had run when the fake committed it. */
  afterPasses: number;
  /** How many passes had run when its transcript arrived or failed; null while neither has. */
  transcribedAfter: number | null;
}>;

export interface OpenAiFake {
  /** Answers each command sent since the last answer, in order: one round. */
  answer(): void;
  /** Answers rounds until the Performer sends nothing more. */
  settle(): void;
  /**
   * The output clears sent so far reach OpenAI, with what was sent before them: each is answered,
   * in order, and clears whatever plays then.
   */
  receiveClears(): void;
  /**
   * The participant starts speaking: what plays is cut when turn detection is on. A commit of the
   * speech is transcribed as `words`, or never when they are null.
   */
  startSpeaking(words?: string | null): string;
  /** OpenAI refuses the next commit with this error code. */
  refuseCommit(code: string): void;
  /**
   * OpenAI refuses the session update sent under this event id with this error code: the session
   * stays as it was.
   */
  refuseUpdate(eventId: string, code: string): void;
  /**
   * OpenAI refuses, from now on, every session update that closes its input (turns turn
   * detection off) with this error code: the session stays as it was.
   */
  refuseInputClosing(code: string): void;
  /** OpenAI's call answers every hang-up from now on this way; each hangs up by default. */
  answerHangUps(answer: HangupAnswer): void;
  /**
   * Audio reaches the input buffer with no speech reported, as while turn detection is off: the
   * next commit with no speech buffered creates an item from it instead of being refused as empty,
   * and its transcript never arrives.
   */
  bufferWithoutSpeech(): string;
  /**
   * The participant stops: the item is committed and a reply may start; its transcript follows,
   * or arrives later when the text is null. An item already committed is never committed again.
   */
  endTurn(itemId: string, text: string | null): void;
  /** An item's transcript arrives. */
  transcribe(itemId: string, text: string): void;
  /** An item's transcription fails. */
  failTranscription(itemId: string): void;
  /** A whole turn. */
  turn(text: string): string;
  /** A reply's words stream and its audio starts. */
  speak(responseId: string, words: readonly string[]): void;
  /**
   * A reply's end, with its whole transcript; or, with another status than `completed`, OpenAI
   * ending it on its own without completing it, with no transcript.
   */
  finish(responseId: string, status?: ResponseStatus): void;
  /** OpenAI adds the reply's audio item to its response, once; returns the item's id. */
  addItem(responseId: string): string;
  /**
   * OpenAI's WebRTC call hears speech and cuts the reply playing, when turn detection is on: it
   * goes on being produced, unheard. Returns the reply cut, or null when none plays. When more
   * than one plays, OpenAI names the one it cuts: the response, and the item if it added one.
   */
  cutOnSpeech(how: ProviderCut): string | null;
  /** A reply's audio played to its end. */
  play(responseId: string): void;
  /** A reply speaks, ends and plays. */
  reply(responseId: string, words: readonly string[]): void;
  /** The reply calls a tool; returns the call's id. */
  call(responseId: string, name: string): string;
  /** Every reply created, in order. */
  replies(): readonly ReplyStart[];
  /** The replies created that are still to be heard. */
  inProgress(): readonly string[];
  /**
   * Every reply created, in order: whether OpenAI is still producing it, its audio, and the text
   * it has produced.
   */
  states(): readonly Readonly<{
    responseId: string;
    generating: boolean;
    audio: FakeReply["audio"];
    text: string;
  }>[];
  /** The id of the last reply created. */
  latest(): string;
  /** The side connection is gone: from now on every side command comes back unavailable. */
  loseSide(): void;
  /** The commands sent so far were lost with the Runtime: none of them will be answered. */
  forget(): void;
  /** Whether the session's turn detection lets OpenAI cut a reply when speech starts. */
  interrupts(): boolean;
  /** The input items removed from OpenAI's conversation, in order. */
  deleted(): readonly string[];
  /** The commands it answered, in the order it answered them; a forgotten one never is. */
  answered(): readonly AnsweredCommand[];
  /** The participant items it committed, in order, and when their transcripts came. */
  committedItems(): readonly CommittedItem[];
  /** How many passes the Run had run when its side connection went, or null while it is up. */
  sideGoneAfter(): number | null;
}

export function fakeOpenAi(host: RealtimeSimulation): OpenAiFake {
  /** What the fake has fed the Run as its answer to the command at hand, while it answers one. */
  let given: RealtimeRaw["type"][] | null = null;
  /** The reply whose audio the command at hand cleared, while it answers one. */
  let clearedNow: string | null = null;

  const sim: RealtimeSimulation = {
    ...host,
    raw(...messages) {
      given?.push(...messages.map(({ type }) => type));
      host.raw(...messages);
    },
  };

  let answeredUpTo = 0;
  let instructions = "";
  let tools: readonly string[] = [];
  let automatic = false;
  let interrupting = false;
  let turnsOn = false;
  let sideGone = false;
  let items = 0;
  let calls = 0;
  let buffered: Readonly<{ itemId: string; words: string | null }> | null = null;
  let withoutSpeech: Readonly<{ itemId: string; words: null }> | null = null;
  let commitRefusal: string | null = null;
  const updateRefusals = new Map<string, string>();
  let inputClosingRefusal: string | null = null;
  let hangupAnswer: HangupAnswer = "ok";
  const replies: FakeReply[] = [];
  const unanswered = new Set<string>();
  const deleted: string[] = [];
  const answered: AnsweredCommand[] = [];
  const committedItems: CommittedItem[] = [];
  let sideGoneAfter: number | null = null;

  const committing = (itemId: string) => {
    committedItems.push({ itemId, afterPasses: sim.passes().length, transcribedAfter: null });
  };

  const transcribing = (itemId: string) => {
    const index = committedItems.findIndex(
      (item) => item.itemId === itemId && item.transcribedAfter === null,
    );
    const item = committedItems[index];

    if (item !== undefined)
      committedItems[index] = { ...item, transcribedAfter: sim.passes().length };
  };

  const replyOf = (responseId: string): FakeReply => {
    const found = replies.find((candidate) => candidate.responseId === responseId);

    if (found === undefined) throw new Error(`no reply ${responseId}`);

    return found;
  };

  const create = (operationId: string | null, own: Readonly<{ instructions: string }> | null) => {
    const responseId = `resp-${String(replies.length + 1)}`;
    replies.push({
      responseId,
      instructions: own?.instructions ?? instructions,
      tools: own === null ? tools : [],
      unansweredCalls: unanswered.size,
      words: [],
      generating: true,
      audio: "none",
      item: null,
    });
    feed(sim, recorded.responseCreated(responseId, operationId));
  };

  const answerOne = (command: RealtimeCommand) => {
    if (command.driver === "call") {
      if (command.op === "create") {
        instructions = command.session.instructions;
        tools = command.session.tools.map(({ name }) => name);
        turnsOn = command.session.turnDetection !== null;
        automatic = command.session.turnDetection?.create_response ?? false;
        interrupting = command.session.turnDetection?.interrupt_response ?? false;
      } else feed(sim, hangupAnswers[hangupAnswer]);

      return;
    }

    const event = command.event;

    if (sideGone) {
      feed(sim, recorded.sideUnavailable(event.event_id));

      return;
    }

    switch (event.type) {
      case "session.update": {
        const closesInput = event.session.audio.input.turn_detection === null;
        const refusal =
          updateRefusals.get(event.event_id) ?? (closesInput ? inputClosingRefusal : null);

        if (refusal !== null) {
          feed(sim, recorded.providerError(event.event_id, refusal));

          return;
        }

        const session = event.session;

        if (session.instructions !== undefined) instructions = session.instructions;

        if (session.tools !== undefined) tools = session.tools.map(({ name }) => name);
        const turns = session.audio.input.turn_detection;
        turnsOn = turns !== null;
        automatic = turns?.create_response ?? false;
        interrupting = turns?.interrupt_response ?? false;
        feed(sim, recorded.sessionUpdated(event));

        return;
      }

      case "response.create":
        create(
          event.response.metadata.runtime_operation_id,
          "instructions" in event.response ? { instructions: event.response.instructions } : null,
        );

        return;
      case "response.cancel": {
        // A reply fed by the test itself is one OpenAI is still producing.
        const reply = replies.find((candidate) => candidate.responseId === event.response_id);

        if (reply?.generating === false) {
          feed(sim, recorded.providerError(event.event_id, "response_cancel_not_active"));

          return;
        }

        if (reply !== undefined) reply.generating = false;
        feed(sim, recorded.responseDone(event.response_id, null, "cancelled"));

        return;
      }

      case "conversation.item.create":
        unanswered.delete(event.item.call_id);

        return;
      case "conversation.item.delete":
        deleted.push(event.item_id);

        return;
      case "input_audio_buffer.commit": {
        const speech = buffered ?? withoutSpeech;

        if (commitRefusal !== null) {
          feed(sim, recorded.providerError(event.event_id, commitRefusal));
          commitRefusal = null;

          return;
        }

        if (speech === null) {
          feed(sim, recorded.providerError(event.event_id, "input_audio_buffer_commit_empty"));

          return;
        }

        buffered = null;
        withoutSpeech = null;
        committing(speech.itemId);

        if (speech.words !== null) transcribing(speech.itemId);
        feed(
          sim,
          recorded.committed(speech.itemId),
          speech.words === null ? [] : recorded.transcribed(speech.itemId, speech.words),
        );

        return;
      }

      case "input_audio_buffer.clear":
        buffered = null;
        withoutSpeech = null;
        feed(sim, recorded.inputCleared());

        return;
      case "output_audio_buffer.clear": {
        const playing = replies.find((reply) => reply.audio === "playing");

        if (playing !== undefined) {
          playing.audio = "cleared";
          clearedNow = playing.responseId;
        }

        feed(sim, recorded.cleared(playing?.responseId ?? null));

        return;
      }
    }
  };

  /** Answers each command sent since the last answer, in order, until the `until`th. */
  const answerUntil = (until: number) => {
    const from = answeredUpTo;
    const commands = sim.commands().slice(from, until);
    answeredUpTo = Math.max(from, until);

    for (const [offset, command] of commands.entries()) {
      const afterPasses = sim.passes().length;
      const answer: RealtimeRaw["type"][] = [];
      given = answer;
      clearedNow = null;
      answerOne(command);
      given = null;
      answered.push({ command: from + offset, afterPasses, answer, cleared: clearedNow });
    }
  };

  const fake: OpenAiFake = {
    answer() {
      answerUntil(sim.commands().length);
    },
    receiveClears() {
      const lastClear = sim
        .commands()
        .findLastIndex(
          (command) =>
            command.driver === "side" && command.event.type === "output_audio_buffer.clear",
        );

      answerUntil(lastClear + 1);
    },
    settle() {
      for (let round = 0; round < 32 && answeredUpTo < sim.commands().length; round += 1)
        fake.answer();
    },
    refuseCommit(code) {
      commitRefusal = code;
    },
    refuseUpdate(eventId, code) {
      updateRefusals.set(eventId, code);
    },
    refuseInputClosing(code) {
      inputClosingRefusal = code;
    },
    answerHangUps(answer) {
      hangupAnswer = answer;
    },
    bufferWithoutSpeech() {
      items += 1;
      const itemId = `item-${String(items)}`;
      withoutSpeech = { itemId, words: null };

      return itemId;
    },
    startSpeaking(words = "") {
      items += 1;
      const itemId = `item-${String(items)}`;

      if (turnsOn) buffered = { itemId, words };
      feed(sim, recorded.speechStarted(itemId));

      // Turn detection interrupts the reply in flight only with `interrupt_response` on.
      if (turnsOn && interrupting)
        for (const reply of replies) {
          if (reply.audio === "playing") {
            reply.audio = "cleared";
            feed(sim, recorded.cleared(reply.responseId));
          }

          if (reply.generating) {
            reply.generating = false;
            feed(sim, recorded.responseDone(reply.responseId, null, "cancelled"));
          }
        }

      return itemId;
    },
    endTurn(itemId, text) {
      // OpenAI commits each item once: speech a commit already took goes on as a new item.
      if (committedItems.some((item) => item.itemId === itemId))
        throw new Error(`OpenAI already committed ${itemId}`);
      buffered = null;
      committing(itemId);
      feed(sim, recorded.turnCommitted(itemId));

      if (turnsOn && automatic) create(null, null);

      if (text !== null) fake.transcribe(itemId, text);
    },
    transcribe(itemId, text) {
      transcribing(itemId);
      feed(sim, recorded.transcribed(itemId, text));
    },
    failTranscription(itemId) {
      transcribing(itemId);
      feed(sim, recorded.transcriptionFailed(itemId));
    },
    turn(text) {
      const itemId = fake.startSpeaking(text);
      fake.endTurn(itemId, text);

      return itemId;
    },
    speak(responseId, words) {
      const reply = replyOf(responseId);
      reply.words.push(...words);

      if (reply.audio === "none") reply.audio = "playing";
      feed(sim, recorded.speaking(responseId, words));
    },
    finish(responseId, status = "completed") {
      const reply = replyOf(responseId);
      reply.generating = false;
      feed(
        sim,
        recorded.responseDone(
          responseId,
          status === "completed" ? reply.words.join("") : null,
          status,
        ),
      );
    },
    addItem(responseId) {
      const reply = replyOf(responseId);

      if (reply.item !== null) return reply.item;
      reply.item = `item-${responseId}`;
      feed(sim, recorded.outputItemAdded(responseId, reply.item));

      return reply.item;
    },
    cutOnSpeech(how) {
      const playing = replies.filter((reply) => reply.audio === "playing");
      const [reply] = playing;

      if (!turnsOn || reply === undefined) return null;
      reply.audio = "cleared";
      // An item OpenAI never added to the reply's response: OpenAI then means the one playing.
      const item = reply.item ?? `item-${reply.responseId}`;
      const alone = playing.length === 1;

      if (how === "cleared_unnamed" && alone) feed(sim, recorded.cleared(null));
      else if (how === "truncated" && (alone || reply.item !== null))
        feed(sim, recorded.truncated(item, null));
      else
        feed(
          sim,
          recorded.cleared(reply.responseId),
          alone || reply.item !== null ? recorded.truncated(item, 1_000) : [],
        );

      return reply.responseId;
    },
    play(responseId) {
      replyOf(responseId).audio = "stopped";
      feed(sim, recorded.played(responseId));
    },
    reply(responseId, words) {
      fake.speak(responseId, words);
      fake.finish(responseId);
      fake.play(responseId);
    },
    call(responseId, name) {
      calls += 1;
      const callId = `call-${String(calls)}`;
      unanswered.add(callId);
      feed(sim, recorded.functionCall(responseId, callId, name));

      return callId;
    },
    replies: () =>
      replies.map(({ instructions: from, tools: offered, unansweredCalls }) => ({
        instructions: from,
        tools: offered,
        unansweredCalls,
      })),
    inProgress: () =>
      replies.flatMap(({ audio, generating, responseId }) =>
        audio === "playing" || (audio === "none" && generating) ? [responseId] : [],
      ),
    states: () =>
      replies.map(({ responseId, generating, audio, words }) => ({
        responseId,
        generating,
        audio,
        text: words.join(""),
      })),
    latest() {
      const last = replies.at(-1);

      if (last === undefined) throw new Error("no reply yet");

      return last.responseId;
    },
    loseSide() {
      if (!sideGone) sideGoneAfter = sim.passes().length;
      sideGone = true;
    },
    forget() {
      answeredUpTo = sim.commands().length;
    },
    interrupts: () => interrupting,
    deleted: () => [...deleted],
    answered: () => [...answered],
    committedItems: () => [...committedItems],
    sideGoneAfter: () => sideGoneAfter,
  };

  return fake;
}
