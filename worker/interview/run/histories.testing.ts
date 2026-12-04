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
 * the plan, not from the core: Product's lists of outcomes and end reasons (D12), the phase order
 * (D23), 30 s for delivery (D27). X4 is checked on Realtime only: Cascade's requests are stateless
 * text turns, so a call leaves nothing at the provider to answer (Cascade's Carry out, X4).
 *
 * The worlds deliver what a provider could: a reply's words only while it is being produced, its
 * audio played only once it has been produced, a call only from a reply still being produced, and
 * nothing from the lost session after a restart. Inputs are package 7's own samples, whose
 * wording no model receives, with shorter durations so generated clock advances reach them.
 *
 * Piece: run (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#rules
 */
import { Arbitrary, Effect, Match, Schema } from "effect";
import {
  isRuntimeEndReason,
  isRuntimeTerminalOutcome,
} from "../../shared/runtimeControllerCallback.ts";
import type { DesignInput } from "../catalog.ts";
import type { AnyCapability } from "../capabilities/capability.ts";
import type { Design } from "../designs/api/design.ts";
import { goodbyeDesign } from "../designs/goodbye/design.ts";
import { originalDesign } from "../designs/original/design.ts";
import { questionsDesign } from "../designs/questions/design.ts";
import type { CascadeCommand, CascadeRaw } from "../executions/cascade/messages.ts";
import type { RealtimeCommand } from "../executions/realtime/messages.ts";
import type { DeliveryOutcome } from "../lifecycle/lifecycle.ts";
import type { Phase } from "../lifecycle/phases.ts";
import type { DeliveredResult } from "../record/result.ts";
import {
  feed as feedCascade,
  onCascade,
  recorded as cascadeRecorded,
  requests,
  sample,
} from "./cascade.testing.ts";
import { nextDueAt } from "./clock.ts";
import type { OutsideEvent } from "./events.ts";
import type { Stored } from "./pass.ts";
import {
  fakeOpenAi,
  feed as feedRealtime,
  onRealtime,
  recorded as realtimeRecorded,
} from "./realtime.testing.ts";
import type { Simulation, SimulatedPass } from "./simulation.testing.ts";

// Actions

export type ToolName = "next_question" | "finish_interview" | "unknown_tool";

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
  | Readonly<{ kind: "speech" }>
  | Readonly<{ kind: "turn_end"; transcript: boolean }>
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

const tools: readonly ToolName[] = ["next_question", "finish_interview", "unknown_tool"];
const reports = ["present", "absent", "silent"] as const;

/** No downtime; past the presence grace and the time limit; past delivery's limit. */
const downtimes = [0, 20_000, 45_000] as const;
const deliveryOutcomes = ["delivered", "temporary_failure", "permanent_refusal"] as const;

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
  [5, () => ({ kind: "speech" })],
  [9, (arg) => ({ kind: "turn_end", transcript: arg % 4 !== 0 })],
  [9, (arg) => ({ kind: "call", tool: pick(tools, arg) })],
  [9, () => ({ kind: "advance" })],
  [3, (arg) => ({ kind: "presence", report: pick(reports, arg) })],
  [1, () => ({ kind: "stop" })],
  [1, () => ({ kind: "failure" })],
  [1, () => ({ kind: "connection_lost" })],
  [1, (arg) => ({ kind: "restart", downtimeMs: pick(downtimes, arg) })],
  [2, (arg) => ({ kind: "delivery", outcome: pick(deliveryOutcomes, arg) })],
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
export type Ending = Readonly<{ act: (typeof endings)[number]; at: "now" | "closing" }>;

export type History = Readonly<{
  /** How far the Run gets before the generated actions: most histories start live. */
  opening: "live" | "connected" | "none";
  actions: readonly Action[];
  ending: Ending;
  /** The outcomes of the delivery attempts while winding down, in turn; then temporary failures. */
  settle: readonly DeliveryOutcome[];
}>;

const smallInt = (maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum })));

export const histories: Arbitrary.Arbitrary<History> = Arbitrary.all({
  opening: Arbitrary.map(smallInt(5), (roll) =>
    roll < 4 ? "live" : roll === 4 ? "connected" : "none",
  ),
  actions: Arbitrary.array(Arbitrary.map(Arbitrary.schema(Roll), actionOf), { maxLength: 60 }),
  ending: Arbitrary.map(smallInt(7), (roll) => ({
    act: pick(endings, roll),
    at: roll < 4 ? ("closing" as const) : ("now" as const),
  })),
  settle: Arbitrary.array(Arbitrary.schema(Schema.Literals(deliveryOutcomes)), { maxLength: 3 }),
});

// Worlds: one design on one execution, through the simulated host

/**
 * When something happened at the provider: the commands already sent then and, among what
 * happened between the same two commands, its order. A command at index `i` was sent after every
 * moment with `sentBefore <= i`.
 */
export type Moment = Readonly<{ sentBefore: number; order: number }>;

/** A tool call the provider made, when, and the phase it found. */
export type ToolCallSeen = Moment & Readonly<{ callId: string; phase: Phase }>;

/** Realtime only: what X4 needs to know about tool calls and replies. */
export type ToolCallWatch<Command> = Readonly<{
  calls: readonly ToolCallSeen[];
  /** When OpenAI created each reply it started on its own. */
  automaticReplies: readonly Moment[];
  /** Whether the command asks for a reply. */
  asksForReply(command: Command): boolean;
  /** The call a command answers, if it answers one. */
  answers(command: Command): string | null;
}>;

/** The simulated host, without what depends on the execution's raw messages. */
type Host<Command> = Pick<
  Simulation<never, Command>,
  "now" | "stored" | "passes" | "commands" | "deliveries" | "send" | "advance" | "presence"
>;

export interface World<Command> {
  host: Host<Command>;
  /** The time of the next clock item, stored or in memory, or null. */
  nextDue(): number | null;
  phase(): Phase;
  connect(): void;
  provider(): void;
  produce(): void;
  finish(): void;
  play(): void;
  speech(): void;
  turnEnd(transcript: boolean): void;
  call(tool: ToolName): void;
  failure(): void;
  connectionLost(): void;
  /** The Runtime restarts: the lost session sends nothing more, its commands go unanswered. */
  restart(downtimeMs: number): void;
  /** Whether the command carries out a decided step: it asks for speech. */
  speaks(command: Command): boolean;
  toolCalls: ToolCallWatch<Command> | null;
}

/** Package 7's sample input for a design, with durations generated advances reach. */
function shortened(contract: string): DesignInput {
  const input = sample(contract);

  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error(`the sample for ${contract} is not an object`);
  const closing = "maximumClosingDurationMs" in input ? { maximumClosingDurationMs: 8_000 } : {};

  return { ...input, interviewingDurationMs: 20_000, ...closing };
}

function realtimeWorld<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  input: DesignInput,
): World<RealtimeCommand> {
  const sim = onRealtime(design, input);
  const openai = fakeOpenAi(sim);
  let connected = false;
  let restarted = false;
  let speaking: string | null = null;
  const calls: ToolCallSeen[] = [];
  const automaticReplies: Moment[] = [];
  let order = 0;

  const moment = (sentBefore: number): Moment => {
    order += 1;

    return { sentBefore, order };
  };

  const phase = () => sim.run().stored.lifecycle.phase;
  const producing = () => openai.states().find(({ generating }) => generating);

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

      if (!restarted && reply !== undefined) openai.speak(reply.responseId, ["<words> "]);
    },
    finish() {
      const reply = producing();

      if (!restarted && reply !== undefined) openai.finish(reply.responseId);
    },
    play() {
      const reply = openai
        .states()
        .find(({ generating, audio }) => !generating && audio === "playing");

      if (!restarted && reply !== undefined) openai.play(reply.responseId);
    },
    speech() {
      if (restarted || speaking !== null) return;
      speaking = openai.startSpeaking("<answer>");
    },
    turnEnd(transcript) {
      if (restarted) return;
      const itemId = speaking ?? openai.startSpeaking("<answer>");
      speaking = null;
      const sentBefore = sim.commands().length;
      const replies = openai.states().length;
      openai.endTurn(itemId, transcript ? "<answer>" : null);

      if (openai.states().length > replies) automaticReplies.push(moment(sentBefore));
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

/** What Cascade's drivers deliver for a command, with or without the Run's session. */
function cascadeAnswer(command: CascadeCommand, session: boolean): readonly CascadeRaw[] {
  if (command.driver === "session")
    return command.op === "release" ? cascadeRecorded.released() : [];

  if (!session) return cascadeRecorded.unavailable(command);

  switch (command.op) {
    case "finalize":
      return cascadeRecorded.finalized();
    case "discard":
      return cascadeRecorded.discarded();
    case "listen":
      return cascadeRecorded.listening(command.opportunityId);
    case "cancel":
    case "stop":
      return command.driver === "output" ? cascadeRecorded.cleared(command.outputId) : [];
    // A reply and its synthesis are produced and played by the history's own actions.
    case "respond":
    case "synthesize":
    case "finish":
      return [];
  }
}

function cascadeWorld<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  input: DesignInput,
): World<CascadeCommand> {
  const sim = onCascade(design, input);
  let connected = false;
  let restarted = false;
  let answered = 0;
  let calls = 0;
  const completed = new Set<string>();
  const delivered = new Set<string>();
  const outputs = () => sim.run().memory.performer?.playback.outputs ?? [];

  const isReply = (outputId: string) =>
    requests(sim).some(({ responseId }) => responseId === outputId);

  const producing = () =>
    outputs().find(
      ({ outputId, stage }) =>
        isReply(outputId) && !completed.has(outputId) && stage !== "cut" && stage !== "played",
    );

  const feed = (...messages: readonly CascadeRaw[]) => {
    if (!restarted) feedCascade(sim, messages);
  };

  return {
    host: sim,
    nextDue: () => nextDueAt(sim.run().memory.clock, sim.run().stored.lifecycle.timers),
    phase: () => sim.run().stored.lifecycle.phase,
    connect() {
      if (connected) return;
      connected = true;
      feed(...cascadeRecorded.connected("session-1"));
    },
    provider() {
      const until = sim.commands().length;
      const sent = sim.commands().slice(answered, until);
      answered = until;

      for (const command of sent) feedCascade(sim, cascadeAnswer(command, !restarted));
    },
    produce() {
      const reply = producing();

      if (reply !== undefined)
        feed({ driver: "model", type: "text", responseId: reply.outputId, text: "<words> " });
    },
    finish() {
      const reply = producing();

      if (reply === undefined) return;
      completed.add(reply.outputId);
      feed({ driver: "model", type: "completed", responseId: reply.outputId });
    },
    play() {
      // Only an output whose explicit end was sent can be delivered to its end.
      const finished = new Set(
        sim
          .commands()
          .flatMap((command) =>
            command.driver === "output" && command.op === "finish" ? [command.outputId] : [],
          ),
      );

      const output = outputs().find(
        ({ outputId, stage }) =>
          finished.has(outputId) &&
          !delivered.has(outputId) &&
          stage !== "cut" &&
          stage !== "played",
      );

      if (output === undefined) return;
      delivered.add(output.outputId);
      feed(...cascadeRecorded.delivered(output.outputId, sim.now() + 1_000));
    },
    speech() {
      feed(...cascadeRecorded.participantSpeech(["<answer>"]));
    },
    turnEnd(transcript) {
      if (transcript) feed(...cascadeRecorded.participantTurn(["<answer>"]));
      else feed({ driver: "speech_input", type: "turn_ended" });
    },
    call(tool) {
      const reply = producing();

      if (reply === undefined) return;
      calls += 1;
      feed({
        driver: "model",
        type: "tool_call",
        responseId: reply.outputId,
        callId: `call-${String(calls)}`,
        name: tool,
        arguments: "{}",
      });
    },
    failure() {
      feed({ driver: "speech_input", type: "failed", code: "<failure>" });
    },
    connectionLost() {
      feed({ driver: "session", type: "closed" });
    },
    restart(downtimeMs) {
      answered = sim.commands().length;
      restarted = true;
      sim.restart(downtimeMs);
    },
    speaks: (command) =>
      (command.driver === "model" && command.op === "respond") ||
      (command.driver === "output" && command.op === "synthesize"),
    toolCalls: null,
  };
}

export type ExecutionName = "Realtime" | "Cascade";

export type Pairing = Readonly<{
  execution: ExecutionName;
  design: string;
  run(history: History): Trace;
}>;

function pairingsOf<State, Input, Caps extends readonly AnyCapability[], Timer>(
  name: string,
  design: Design<State, Input, Caps, Timer>,
  contract: string,
): readonly Pairing[] {
  return [
    {
      execution: "Realtime",
      design: name,
      run: (history) => record(realtimeWorld(design, shortened(contract)), history),
    },
    {
      execution: "Cascade",
      design: name,
      run: (history) => record(cascadeWorld(design, shortened(contract)), history),
    },
  ];
}

/** Every design on every execution the catalog pairs it with. */
export const pairings: readonly Pairing[] = [
  ...pairingsOf("Original", originalDesign, "original-interview-input/v1"),
  ...pairingsOf("Goodbye", goodbyeDesign, "goodbye-interview-input/v1"),
  ...pairingsOf("Questions", questionsDesign, "questions-interview-input/v1"),
];

// Running a history and keeping its trace

export type PassRecord = Readonly<{
  /** The stored state the pass started from: the last pass's, or the store after a restart. */
  before: Stored;
  pass: SimulatedPass<unknown>;
  /** Whether one of the pass's commands asks for speech. */
  spoke: boolean;
}>;

/** Realtime only: the tool calls, where replies started, and where each call was answered. */
export type ToolCallLog = Readonly<{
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

export type RestartRecord = Readonly<{
  /** The number of passes before the restart. */
  passIndex: number;
  /** What the restarted Runtime reads: the last write. */
  stored: Stored;
}>;

export type Trace = Readonly<{
  passes: readonly PassRecord[];
  restarts: readonly RestartRecord[];
  deliveries: readonly DeliveredResult[];
  final: Stored;
  /** Whether the Run was still active after the history wound down: it did not end. */
  stuck: boolean;
  /** An exception the core or the world threw, if any. */
  thrown: string | null;
  toolCalls: ToolCallLog | null;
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

function record<Command>(world: World<Command>, history: History): Trace {
  const sim = world.host;
  const passes: PassRecord[] = [];
  const restarts: RestartRecord[] = [];
  let before = sim.stored();
  let seen = 0;
  let outcomesSent = 0;
  let thrown: string | null = null;

  const flush = () => {
    for (const pass of sim.passes().slice(seen)) {
      const spoke = pass.outputs.some(
        (output) => output.kind === "command" && world.speaks(output.command),
      );

      passes.push({ before, pass, spoke });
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
        return world.speech();
      case "turn_end":
        return world.turnEnd(action.transcript);
      case "call":
        return world.call(action.tool);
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

const json = (value: Stored | DeliveredResult | readonly string[] | undefined) =>
  JSON.stringify(value);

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
          return `${where}: ${String(end.reason)} is not one of Product's end reasons`;

        if (!isRuntimeTerminalOutcome(end.outcome))
          return `${where}: ${String(end.outcome)} is not one of Product's outcomes`;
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
];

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
