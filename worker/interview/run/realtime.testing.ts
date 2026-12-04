/**
 * Test support: Runs on the Realtime execution through the simulated host, fed with the Realtime
 * drivers' message sequences, and a fake OpenAI that answers the Performer's commands the way
 * the side connection does: it acknowledges session updates and keeps the session they set,
 * creates the replies asked for, starts a reply on its own at a turn's end when the session's
 * turn detection creates responses, cuts what plays when the participant starts speaking only
 * when that turn detection interrupts responses, cancels, clears, commits and hangs up. Once its
 * side connection is gone, as after a restart, the side driver answers every command it is
 * given as unavailable; the call is still hung up. Replies record the instructions and tools they started
 * from. Inputs are package 7's own samples, whose wording no model receives, or placeholders.
 *
 * Piece: run (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#delivery
 */
import type { DesignInput } from "../catalog.ts";
import type { AnyCapability } from "../capabilities/capability.ts";
import type { ConformanceHarness, ConformanceReply } from "../capabilities/conformance.testing.ts";
import type { Design } from "../designs/api/design.ts";
import * as recorded from "../executions/realtime/fakeDrivers.testing.ts";
import type { ClientEvent, RealtimeCommand, RealtimeRaw } from "../executions/realtime/messages.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import { defaultRealtime, realtimeExecution } from "../executions/realtime/performer.ts";
import { defaultRealtimeSettings } from "../executions/realtime/state.ts";
import { repeated } from "./claims.testing.ts";
import { simulate, type Simulation } from "./simulation.testing.ts";

export { recorded };

export type RealtimeSimulation = Simulation<RealtimeRaw, RealtimeCommand>;

export function onRealtime<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  input: DesignInput,
  interruption: Interruption = "not_allowed",
): RealtimeSimulation {
  const execution =
    interruption === defaultRealtime.interruption
      ? defaultRealtime
      : realtimeExecution({ ...defaultRealtimeSettings, interruption });

  return simulate({ design, execution, input, now: 0 });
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
 * ends among them (D29), and its first words.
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

type FakeReply = {
  readonly responseId: string;
  readonly instructions: string;
  readonly tools: readonly string[];
  readonly unansweredCalls: number;
  words: string[];
  generating: boolean;
  audio: "none" | "playing" | "stopped" | "cleared";
};

export interface OpenAiFake {
  /** Answers each command sent since the last answer, in order: one round. */
  answer(): void;
  /** Answers rounds until the Performer sends nothing more. */
  settle(): void;
  /**
   * The participant starts speaking: what plays is cut when turn detection is on. A commit of the
   * speech is transcribed as `words`, or never when they are null.
   */
  startSpeaking(words?: string | null): string;
  /** OpenAI refuses the next commit with this error code. */
  refuseCommit(code: string): void;
  /**
   * Audio reaches the input buffer with no speech reported, as while turn detection is off: the
   * next commit with no speech buffered creates an item from it instead of being refused as empty,
   * and its transcript never arrives.
   */
  bufferWithoutSpeech(): string;
  /**
   * The participant stops: the item is committed and a reply may start; its transcript follows,
   * or arrives later when the text is null.
   */
  endTurn(itemId: string, text: string | null): void;
  /** An item's transcript arrives. */
  transcribe(itemId: string, text: string): void;
  /** A whole turn. */
  turn(text: string): string;
  /** A reply's words stream and its audio starts. */
  speak(responseId: string, words: readonly string[]): void;
  /** A reply's end, with its whole transcript. */
  finish(responseId: string): void;
  /** A reply's audio played to its end. */
  play(responseId: string): void;
  /** A reply speaks, ends and plays. */
  reply(responseId: string, words: readonly string[]): void;
  /** The reply calls a tool; returns the call's id. */
  call(responseId: string, name: string): string;
  /** Every reply created, in order. */
  replies(): readonly ConformanceReply[];
  /** The replies created that are still to be heard. */
  inProgress(): readonly string[];
  /** Every reply created, in order: whether OpenAI is still producing it, and its audio. */
  states(): readonly Readonly<{
    responseId: string;
    generating: boolean;
    audio: FakeReply["audio"];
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
}

export function fakeOpenAi(sim: RealtimeSimulation): OpenAiFake {
  let answered = 0;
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
  const replies: FakeReply[] = [];
  const unanswered = new Set<string>();
  const deleted: string[] = [];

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
      } else feed(sim, recorded.hungUp());

      return;
    }

    const event = command.event;

    if (sideGone) {
      feed(sim, recorded.sideUnavailable(event.event_id));

      return;
    }

    switch (event.type) {
      case "session.update": {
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

        if (playing !== undefined) playing.audio = "cleared";
        feed(sim, recorded.cleared(playing?.responseId ?? null));

        return;
      }
    }
  };

  const fake: OpenAiFake = {
    answer() {
      const until = sim.commands().length;
      const commands = sim.commands().slice(answered, until);
      answered = until;

      for (const command of commands) answerOne(command);
    },
    settle() {
      for (let round = 0; round < 32 && answered < sim.commands().length; round += 1) fake.answer();
    },
    refuseCommit(code) {
      commitRefusal = code;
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
      buffered = null;
      feed(sim, recorded.turnCommitted(itemId));

      if (turnsOn && automatic) create(null, null);

      if (text !== null) fake.transcribe(itemId, text);
    },
    transcribe(itemId, text) {
      feed(sim, recorded.transcribed(itemId, text));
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
    finish(responseId) {
      const reply = replyOf(responseId);
      reply.generating = false;
      feed(sim, recorded.responseDone(responseId, reply.words.join("")));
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
      replies.map(({ responseId, generating, audio }) => ({ responseId, generating, audio })),
    latest() {
      const last = replies.at(-1);

      if (last === undefined) throw new Error("no reply yet");

      return last.responseId;
    },
    loseSide() {
      sideGone = true;
    },
    forget() {
      answered = sim.commands().length;
    },
    interrupts: () => interrupting,
    deleted: () => [...deleted],
  };

  return fake;
}

/**
 * The capabilities' conformance harness on Realtime (D25): the fake OpenAI answers every
 * command, and each reply plays out with a placeholder transcript before the participant speaks.
 */
export const realtimeConformance: ConformanceHarness = {
  run(design, input) {
    const sim = onRealtime(design, input);
    const openai = fakeOpenAi(sim);

    const playOut = () => {
      for (let guard = 0; guard < 16; guard += 1) {
        openai.settle();
        const [responseId] = openai.inProgress();

        if (responseId === undefined) return;
        openai.reply(responseId, ["<reply>"]);
      }
    };

    return {
      goLive() {
        goLive(sim);
        openai.settle();
      },
      participantTurn(text) {
        playOut();
        openai.turn(text);
        openai.settle();
      },
      callTool(name) {
        openai.call(openai.latest(), name);
        openai.settle();
      },
      replies: () => openai.replies(),
      sentences: () => [],
      toolCalls: () =>
        sim.stored().record.toolCalls.map(({ name, disposition }) => ({ name, disposition })),
    };
  },
};
