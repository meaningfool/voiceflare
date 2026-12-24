/**
 * Test support: Cascade's world for the property-based oracle (`runner.testing.ts`). Its histories
 * feed what the Cascade driver delivers, through the fake Cascade driver (`../cascade.testing.ts`),
 * and its own invariants judge what only Cascade has: interruption enforced by its own input gate
 * (Invariant 8), the gate opening only a cushion after the agent's output played, a cut output
 * filed with the words its speech's timestamps say played, the conversation the model reads
 * agreeing with the Record, no tool offered before the participant has said anything, and a finish
 * call from a reply offered it closing the Run. For the invariants every execution keeps, it
 * reports what the driver still owed the Run, an answer to each of Ending's operations, settling
 * the last answer's finalization included, and when each output's audio ended on the page's
 * playhead.
 *
 * The world delivers what Cascade's providers could: a reply's events only for a reply asked for,
 * a tool call only from a reply whose request offered tools, speech only for an output whose text
 * is known, the participant's speech only while a
 * recognition stream is open and the page's audio reaches it, and nothing once a provider's
 * operation is lost or the Runtime restarted. As a leak the Runtime must still handle, a closed
 * recognition stream can report speech late, over the agent. The providers answer each history
 * their own way all along (`CascadeAnswers`): in one history in three the finalization settling the
 * last answer settles nothing or never comes back; in one in three the model refuses one of the
 * replies to the participant; and a provider's operation, when one is lost, is lost on any part
 * with any of the codes the driver reports. Every message type the driver delivers is in a coverage
 * table the compiler holds to `CascadeRaw`, and the histories must feed it.
 *
 * Every design runs with interruption not allowed, and one also with it allowed. The expected
 * values come from what the fake says: when each output's audio started and ended on the
 * playhead, its words, and whether an output was in flight when the participant spoke, which
 * counts the outputs the Runtime's commands asked for that the fake has not answered yet.
 *
 * Ordered steps, whose replies are gated and which asks the decision model silently, runs in
 * histories of its own (`orderedStepsHistories`), so provider-led's are the same as before: they
 * make no tool call, which no ordered step offers, and the decision model answers the oldest
 * observation it was asked (`decide`), whether the step is complete and whether the participant
 * wants to stop, with or without a probability, all along as its history's answers say: answering,
 * failing, or never answering, so the 3 s wait expires. When it was asked none it has not settled,
 * the participant first answers what was said, as `call` has them do on provider-led. Its own invariants are Cascade's, and two
 * more judge the observations: speech that counts cancels the one awaited, and each one's
 * conversation is the active step's alone, as the Record held it by the pass that asked it.
 *
 * Piece: run (test support)
 * Implements: none
 */
import { Arbitrary, Schema } from "effect";
import type { DesignInput } from "../../catalog.ts";
import type { Design } from "../../designs/api/design.ts";
import { withFarewell, withoutFarewell } from "../../designs/api/inputSamples.testing.ts";
import { orderedSteps } from "../../designs/api/inputSamples.testing.ts";
import { orderedStepsDesign } from "../../designs/orderedSteps/design.ts";
import { providerLedDesign } from "../../designs/providerLed/design.ts";
import type { CascadeCommand, CascadePart, CascadeRaw } from "../../executions/cascade/messages.ts";
import type { ObservationAnswer } from "../../executions/contract/events.ts";
import type { Interruption } from "../../executions/contract/interruption.ts";
import type { Phase } from "../../lifecycle/phases.ts";
import type { TranscriptEntry } from "../../record/record.ts";
import {
  cascadeLabel,
  fakeCascade,
  onCascade,
  type CascadeFaults,
  type CascadeSimulation,
  type FakeOutput,
} from "../cascade.testing.ts";
import { nextDueAt } from "../clock.ts";
import type { SimulatedPass } from "../simulation.testing.ts";
import {
  agentEntry,
  commandDebts,
  defaultClosingCapMs,
  firstFailure,
  histories,
  lifecycle,
  participantEntries,
  participantEntry,
  passName,
  pick,
  record,
  sentBy,
  shortened,
  type Action,
  type ClosingPlan,
  type Coverage,
  type Invariant,
  type Pairing,
  type Weighted,
  type World,
} from "./runner.testing.ts";

type ToolName = "finish" | "unknown_tool";

/** What a history does on Cascade besides the lifecycle's actions. */
type CascadeAction =
  /** The page attached. */
  | Readonly<{ kind: "connect" }>
  /** The driver answers every command sent since it last did. */
  | Readonly<{ kind: "provider" }>
  /** The model answers the oldest reply asked for, with words or none. */
  | Readonly<{ kind: "model"; words: boolean }>
  /**
   * The model answers a reply with words and a tool call. Only a reply asked for once the
   * participant said something offers tools, so when the reply the model owes offered none, the
   * participant answers first (`reachTools`).
   */
  | Readonly<{ kind: "call"; tool: ToolName }>
  /** The oldest output whose text is known and whose speech has not started starts it. */
  | Readonly<{ kind: "play"; timestamps: boolean }>
  /** The oldest output whose speech started and has not completed completes it. */
  | Readonly<{ kind: "complete" }>
  /** The participant starts speaking; with `leak`, a closed recognition stream reports it late. */
  | Readonly<{ kind: "speech"; leak: boolean }>
  /** The recognition stream takes the participant's turn as ended, with its words or none. */
  | Readonly<{ kind: "turn_end"; words: boolean }>
  /** A provider's operation is lost. */
  | Readonly<{ kind: "failure" }>
  /**
   * The clock moves on by `ms`, firing what falls due: part of an output plays, so that speech or
   * a Stop can cut it between two words.
   */
  | Readonly<{ kind: "wait"; ms: number }>
  /**
   * The decision model settles the oldest observation it was asked, as the history's answers say:
   * whether the step is complete, whether the participant wants to stop, and with a probability
   * of `true` or none.
   */
  | Readonly<{ kind: "decide"; complete: boolean; stop: boolean; probability: boolean }>;

const tools: readonly ToolName[] = ["finish", "unknown_tool"];

/**
 * A reply's words: enough for a cut to fall between two of them, the last naming its output, so
 * that no two replies say the same.
 */
const replyWordsOf = (outputId: string) => `One two three four five ${outputId}`;

/** How often each action is generated on Cascade, lifecycle's included, out of the total. */
const weighted: readonly Weighted<Action<CascadeAction>>[] = [
  [16, () => ({ kind: "provider" })],
  [3, () => ({ kind: "connect" })],
  [3, lifecycle.audioReady],
  [8, (arg) => ({ kind: "model", words: arg !== 5 })],
  [10, (arg) => ({ kind: "play", timestamps: arg !== 5 })],
  [8, () => ({ kind: "complete" })],
  [9, (arg) => ({ kind: "speech", leak: arg % 3 === 0 })],
  [8, (arg) => ({ kind: "turn_end", words: arg !== 5 })],
  [5, (arg) => ({ kind: "call", tool: pick(tools, arg) })],
  [12, lifecycle.advance],
  [6, (arg) => ({ kind: "wait", ms: (arg + 1) * 170 })],
  [3, lifecycle.presence],
  [1, lifecycle.stop],
  [1, () => ({ kind: "failure" })],
  [1, lifecycle.restart],
  [2, lifecycle.delivery],
];

/**
 * How the decision model answers each observation all along: with the answers a history's `decide`
 * gives, with a failure, or never, so the observation's wait expires.
 */
type Observing = "answers" | "fails" | "silent";

/** How Cascade's providers answer a history all along: how they misbehave, if they do. */
type CascadeAnswers = CascadeFaults & Readonly<{ observing: Observing }>;

/** The parts and codes of the provider operations the driver reports lost. */
const lostOperations: readonly Readonly<{ part: CascadePart; code: string }>[] = [
  { part: "speech_input", code: "soniox_closed_1011" },
  { part: "speech_input", code: "gradium_stt_error_1008" },
  { part: "language_model", code: "cerebras_stream_closed" },
  { part: "language_model", code: "openai_failed_server_error" },
  { part: "speech_output", code: "synthesis_lost" },
  { part: "speech_output", code: "gradium_tts_error_1011" },
];

const roll = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })));

const faults = {
  finalization: Arbitrary.map(roll, (finalized) =>
    finalized === 5
      ? ("lost" as const)
      : finalized === 4
        ? ("empty" as const)
        : ("settled" as const),
  ),
  refusesReply: Arbitrary.map(roll, (refused) => (refused >= 4 ? refused - 3 : null)),
  lost: Arbitrary.map(roll, (operation) => pick(lostOperations, operation)),
};

const describeFaults = ({ finalization, refusesReply, lost }: CascadeFaults) =>
  `the last answer's finalization: ${finalization}; the model refuses reply ${
    refusesReply === null ? "none" : String(refusesReply)
  } to the participant; a lost operation: ${lost.part}, ${lost.code}`;

/**
 * Histories on Cascade: in one history in six the finalization settles nothing, and in one in six
 * it never comes back; in one in three the model refuses the first or the second reply to the
 * participant. Shrinking a roll towards zero makes the providers behave. No decision model is
 * asked in them.
 */
export const cascadeHistories = histories<CascadeAction, CascadeAnswers>({
  actions: weighted,
  answers: Arbitrary.map(Arbitrary.all(faults), (drawn): CascadeAnswers => ({
    ...drawn,
    observing: "answers",
  })),
  describeAnswers: describeFaults,
});

/**
 * How often each action is generated on Cascade under ordered steps: Cascade's own but the tool
 * call, which no ordered step offers, and the decision model's answers.
 */
const orderedWeighted: readonly Weighted<Action<CascadeAction>>[] = [
  ...weighted.filter(([, make]) => make(0).kind !== "call"),
  [
    8,
    (arg) => ({ kind: "decide", complete: arg % 2 === 1, stop: arg === 4, probability: arg >= 3 }),
  ],
];

/**
 * Histories on Cascade under ordered steps: the providers misbehave as in Cascade's own, and in
 * one history in six the decision model fails every observation, and in one in six it never
 * answers one.
 */
export const orderedStepsHistories = histories<CascadeAction, CascadeAnswers>({
  actions: orderedWeighted,
  answers: Arbitrary.all({
    ...faults,
    observing: Arbitrary.map(roll, (observed): Observing =>
      observed === 5 ? "silent" : observed === 4 ? "fails" : "answers",
    ),
  }),
  describeAnswers: (answers) =>
    `${describeFaults(answers)}; the decision model: ${answers.observing}`,
});

/** A message's variant, as the coverage table names it. */
function variantOf(raw: CascadeRaw): string {
  if (raw.type === "provider.lost") return `${raw.type} · ${raw.part}`;

  if (raw.type === "input.finalized")
    return `${raw.type} · ${raw.text === null ? "none" : "words"}`;

  return raw.type;
}

/** The decision model's answer to one question, as a history's `decide` gives it. */
function answerOf(
  decided: Extract<CascadeAction, { kind: "decide" }>,
  question: string,
): ObservationAnswer {
  const value = question === "wantsToStop" ? decided.stop : decided.complete;

  return decided.probability
    ? { kind: "boolean", value, probability: value ? 0.75 : 0.25 }
    : { kind: "boolean", value };
}

/** What the decision model answers while a history winds down: the step is complete. */
const windingDown: Extract<CascadeAction, { kind: "decide" }> = {
  kind: "decide",
  complete: true,
  stop: false,
  probability: false,
};

/**
 * One entry per message type the Cascade driver delivers: a type added to `CascadeRaw` fails to
 * compile until the histories feed it or its entry says why they do not (`histories.typecheck.ts`).
 */
export type CascadeCoverage = { readonly [Type in CascadeRaw["type"]]: Coverage };

export const cascadeCoverage: CascadeCoverage = {
  "session.ready": { fedBy: "`connect`, and every opening but none" },
  "provider.lost": {
    fedBy:
      "`failure`, and a history that ends with one, on the part its history's answers give; and a reply the model refuses",
    variants: ["speech_input", "language_model", "speech_output"],
  },
  "input.started": { fedBy: "`speech`" },
  "input.ended": { fedBy: "`turn_end`" },
  "input.finalized": {
    fedBy:
      "the driver's answer to settling the last answer, in Ending: with the words it heard, or none",
    variants: ["words", "none"],
  },
  "reply.started": { fedBy: "`model`, `call`, and winding down" },
  "reply.text": { fedBy: "`model` with words, `call`, and winding down" },
  "reply.tool_call": { fedBy: "`call` on a reply whose request offered tools" },
  "reply.completed": { fedBy: "`model`, `call`, and winding down" },
  "speech.audio": { fedBy: "`play`, and winding down" },
  "speech.words": { fedBy: "`play` with timestamps, and winding down" },
  "speech.ended": { fedBy: "`complete`, and winding down" },
  usage: { fedBy: "a recognition stream closing: `deafen`, a fresh `listen`, the release" },
  "observation.started": { fedBy: "`decide` under ordered steps, as the decision model is asked" },
  "observation.completed": {
    fedBy: "`decide` under ordered steps when the decision model answers, and winding down",
  },
  "observation.failed": {
    fedBy: "`decide` under ordered steps when the decision model fails, and winding down",
  },
  "ending.answered": { fedBy: "the driver's answer to every other Ending operation" },
};

/** Speech the fake reported, as the world saw it then. */
type SpeechSeen = Readonly<{
  /**
   * The commit the Runtime gives it: the next `input-<n>`, or, when it continues speech heard
   * whose turn has not ended and no fresh recognition stream opened since, that speech's.
   */
  commitId: string;
  /** It continues the commit of speech heard before, which started it. */
  continued: boolean;
  /** Its commit is ignored: started over an output in flight while interruption is not allowed. */
  ignored: boolean;
  phase: Phase;
  at: number;
  /**
   * An output was in flight: asked for by the Runtime's commands, answered by the fake or not yet,
   * and neither cut nor, as the fake says, played to its end.
   */
  over: boolean;
  /** The outputs in flight whose audio had started playing. */
  playing: readonly string[];
  /** The outputs the Runtime cut as the speech started. */
  stopped: readonly string[];
  /**
   * The observation awaited as the speech started: the last the Runtime's commands asked for,
   * which they had not cancelled and the fake had not settled.
   */
  awaited: string | null;
  /** Whether the Runtime cancelled that observation as the speech started. */
  cancelled: boolean;
}>;

/** A tool call the model made, and the phase it found and left. */
type CallSeen = Readonly<{
  outputId: string;
  tool: ToolName;
  phase: Phase;
  after: Phase;
  /** The request of the reply that made it offered that tool. */
  offered: boolean;
  /** The Runtime had not cut the reply that made it. */
  uncut: boolean;
}>;

export type CascadeObserved = Readonly<{
  speech: readonly SpeechSeen[];
  calls: readonly CallSeen[];
  setting: Interruption;
  /** Every output, as the fake says it went. */
  outputs: readonly FakeOutput[];
  /** The passes, as the trace's are, with the commands each sent. */
  passes: readonly SimulatedPass<CascadeCommand>[];
}>;

/** The shortest cushion after an output played before the gate may open: 150 ms, as planned. */
const shortestCushionMs = 150;

/** The longest cushion after an output played before the gate opens: 200 ms, as planned. */
const longestCushionMs = 200;

function cascadeWorld<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  input: DesignInput,
  interruption: Interruption,
  answers: CascadeAnswers,
): World<CascadeCommand, CascadeAction, CascadeObserved> {
  const simulated = onCascade(design, input, interruption);
  const fed = new Set<string>();
  /** How many passes had run when the driver answered each Ending operation, by its directive. */
  const endingAnswered = new Map<string, number>();
  /** How many passes had run before each restart. */
  const restarts: number[] = [];

  const sim: CascadeSimulation = {
    ...simulated,
    raw(...messages) {
      for (const message of messages) {
        fed.add(variantOf(message));

        if (
          (message.type === "ending.answered" || message.type === "input.finalized") &&
          !endingAnswered.has(message.directiveId)
        )
          endingAnswered.set(message.directiveId, simulated.passes().length);
      }

      simulated.raw(...messages);
    },
  };

  const cascade = fakeCascade(sim, answers);
  const speech: SpeechSeen[] = [];
  const calls: CallSeen[] = [];
  let commits = 0;

  /**
   * The commit of the speech heard whose turn has not ended, as the Runtime names it, with whether
   * it is ignored and how many commands had been sent when it started; null when none is open.
   */
  let open: Readonly<{ commitId: string; ignored: boolean; sent: number }> | null = null;
  const phase = () => sim.run().stored.lifecycle.phase;

  /** The words of the reply the model owes next, its own. */
  const owedWords = () =>
    replyWordsOf(
      cascade.outputs().find((output) => output.kind === "reply" && !output.replied)?.outputId ??
        "none",
    );

  /** The words of the participant's turn heard last, its own: each commit says something else. */
  const answerWords = () => `<answer ${String(commits)}>`;

  /** Whether the Runtime cut the output among its first `sent` commands. */
  const cut = (outputId: string, sent = sim.commands().length) =>
    sim
      .commands()
      .slice(0, sent)
      .some((command) => command.op === "cancel_output" && command.outputId === outputId);

  /**
   * The observation the Runtime awaits, by the commands it sent: the last one it asked for, unless
   * it cancelled it since or the decision model settled it. The fake's own list lags the commands
   * until it answers them, so it only says which one was settled: an observation asked for and
   * cancelled between two of its answers would otherwise still read as awaited.
   */
  const awaitedObservation = (): string | null => {
    const commands = sim.commands();
    const asked = commands.findLast((command) => command.op === "observe");

    if (asked?.op !== "observe") return null;
    const { observationId } = asked;

    const cancelled = commands.some(
      (command) => command.op === "cancel_observation" && command.observationId === observationId,
    );

    const settled = cascade
      .observations()
      .some((observation) => observation.observationId === observationId && observation.settled);

    return cancelled || settled ? null : observationId;
  };

  /**
   * The outputs in flight, as the Runtime holds them: those the fake plays or will play, and those
   * the Runtime asked for that the fake has not answered yet, which it holds in flight from the
   * pass that asked; neither cut since. The fake's own list lags the commands until it answers
   * them: an output asked for in the pass a turn ended, with the recognition stream closed in the
   * same pass, would otherwise read as none to speech heard before the fake answers.
   */
  const inFlight = (): readonly string[] => [
    ...cascade.pending().map(({ outputId }) => outputId),
    ...cascade
      .unanswered()
      .flatMap((command) =>
        (command.op === "respond" || command.op === "say") && !cut(command.outputId)
          ? [command.outputId]
          : [],
      ),
  ];

  /**
   * The participant starts speaking, if the fake reports it, and the world keeps what it saw as
   * they did. Returns whether they were heard.
   */
  const startSpeaking = (leak: boolean): boolean => {
    const pending = cascade.pending();
    const over = inFlight().length > 0;
    const at = phase();
    const now = sim.now();
    const sent = sim.commands().length;
    const awaited = awaitedObservation();

    // Speech continues the commit still open until its turn ends or a fresh stream opens.
    const continued =
      open !== null &&
      !sim
        .commands()
        .slice(open.sent)
        .some((command) => command.op === "listen")
        ? open
        : null;

    if (!cascade.speakUp("<words>", leak)) return false;

    if (continued === null) commits += 1;
    const commit = continued ?? {
      commitId: `input-${String(commits)}`,
      ignored: interruption === "not_allowed" && over,
      sent,
    };

    open = commit;
    const after = sim.commands().slice(sent);
    speech.push({
      commitId: commit.commitId,
      continued: continued !== null,
      ignored: commit.ignored,
      phase: at,
      at: now,
      over,
      playing: pending
        .filter((output) => output.startsAt !== null && output.startsAt <= now)
        .map((output) => output.outputId),
      stopped: after.flatMap((command) =>
        command.op === "cancel_output" ? [command.outputId] : [],
      ),
      awaited,
      cancelled: after.some(
        (command) => command.op === "cancel_observation" && command.observationId === awaited,
      ),
    });

    return true;
  };

  /**
   * Brings the Run to an observation for the decision model to settle, as only an answer of the
   * participant's does. When it was asked none it has not settled, the model answers the reply it
   * owes with words, every output in flight plays to its end, the clock moves on past the gate's
   * cushion, and the participant answers, heard by any recognition stream open, their turn ending
   * with words.
   */
  const reachObservation = (): void => {
    cascade.answer();

    if (cascade.observations().some((observation) => !observation.settled)) return;

    if (cascade.outputs().some((output) => output.kind === "reply" && !output.replied)) {
      cascade.reply(owedWords());
      cascade.answer();
    }

    for (const output of cascade.pending()) cascade.speak(output.outputId);
    cascade.answer();

    const quietAt = Math.max(
      sim.now(),
      ...cascade
        .pending()
        .flatMap((output) => (output.endsAt === null ? [] : [output.endsAt + longestCushionMs])),
    );

    if (quietAt > sim.now()) sim.advance(quietAt - sim.now());
    cascade.answer();

    if (cascade.speaking() || startSpeaking(false)) endTurn(answerWords());
    cascade.answer();
  };

  /**
   * The recognition stream takes the participant's turn as ended, if it hears them: their speech
   * is committed then, or was already, by the fresh stream Carry out asked for in its place.
   */
  const endTurn = (words: string): void => {
    if (cascade.speaking()) open = null;
    cascade.endTurn(words);
  };

  /**
   * The decision model settles the oldest observation it was asked, as the history's answers say:
   * with these answers, a failure, or not at all.
   */
  const decide = (decided: Extract<CascadeAction, { kind: "decide" }>): void => {
    cascade.answer();

    if (answers.observing === "silent") return;

    if (answers.observing === "fails") {
      cascade.settleObservation({ kind: "fail", code: "decision_model_failed" });

      return;
    }

    cascade.settleObservation((question) => answerOf(decided, question));
  };

  /**
   * Brings the model to a reply whose request offered tools, as only an answer of the
   * participant's does. When the reply the model owes offered none, or it owes none, the model
   * answers that reply with words and its speech plays to its end, the clock moving on past the
   * gate's cushion, and the participant then answers, heard by any recognition stream open, their
   * turn ending with words.
   */
  const reachTools = (): void => {
    cascade.answer();
    const owed = cascade.outputs().find((output) => output.kind === "reply" && !output.replied);

    if ((owed?.request?.tools.length ?? 0) > 0) return;

    if (owed !== undefined) {
      cascade.reply(owedWords());
      cascade.answer();
      cascade.speak(owed.outputId);
      cascade.answer();
    }

    const quietAt = Math.max(
      sim.now(),
      ...cascade
        .pending()
        .flatMap((output) => (output.endsAt === null ? [] : [output.endsAt + longestCushionMs])),
    );

    if (quietAt > sim.now()) sim.advance(quietAt - sim.now());
    cascade.answer();

    if (cascade.speaking() || startSpeaking(false)) endTurn(answerWords());
    cascade.answer();
  };

  const act = (action: CascadeAction): void => {
    switch (action.kind) {
      case "connect":
        return cascade.ready();
      case "provider":
        return cascade.answer();
      case "model":
        cascade.reply(action.words ? owedWords() : "");

        return;
      case "call": {
        reachTools();
        const before = phase();
        const sent = sim.commands().length;
        const outputId = cascade.reply(owedWords(), action.tool);
        const output = cascade.outputs().find((candidate) => candidate.outputId === outputId);

        if (outputId !== null && output?.called === action.tool)
          calls.push({
            outputId,
            tool: action.tool,
            phase: before,
            after: phase(),
            offered: output.request?.tools.some(({ name }) => name === action.tool) === true,
            uncut: !cut(outputId, sent),
          });

        return;
      }

      case "play": {
        const next = cascade
          .outputs()
          .find((output) => output.replied && output.startsAt === null && !output.cancelled);

        if (next !== undefined) cascade.play(next.outputId, action.timestamps);

        return;
      }

      case "complete": {
        const next = cascade
          .outputs()
          .find((output) => output.replied && !output.spoken && !output.cancelled);

        if (next !== undefined) cascade.complete(next.outputId);

        return;
      }

      case "speech":
        startSpeaking(action.leak);

        return;

      case "turn_end":
        return endTurn(action.words ? answerWords() : "");
      case "failure":
        return cascade.lose();
      case "wait":
        return sim.advance(action.ms);
      case "decide":
        reachObservation();

        return decide(action);
    }
  };

  return {
    host: sim,
    nextDue: () => nextDueAt(sim.run().memory.clock, sim.run().stored.lifecycle.timers),
    phase,
    opening: {
      connected: [{ kind: "provider" }, { kind: "connect" }],
      live: [
        { kind: "provider" },
        { kind: "connect" },
        lifecycle.audioReady(),
        { kind: "provider" },
      ],
    },
    act,
    fail: () => cascade.lose(),
    carryOn() {
      cascade.answer();

      while (cascade.reply("Winding down now.") !== null) cascade.answer();

      for (const output of cascade.outputs()) cascade.speak(output.outputId);
      cascade.answer();

      // The decision model settles every observation still asked, as it answers all along, until
      // the release closes the driver, which aborts the rest.
      while (
        answers.observing !== "silent" &&
        !cascade.closed() &&
        cascade.observations().some((observation) => !observation.settled)
      )
        decide(windingDown);
      cascade.answer();
    },
    restart(downtimeMs) {
      open = null;
      restarts.push(sim.passes().length);
      cascade.restarted();
      sim.restart(downtimeMs);
    },
    // A decided step: speech, or a question to the decision model.
    speaks: (command) =>
      command.op === "respond" || command.op === "say" || command.op === "observe",
    stops: (command) => command.op === "cancel_output",
    // Cascade's providers never cut an output on their own.
    providerCuts: () => [],
    // Cascade's only cut, a cancel, names the output it cuts.
    commandedCuts: () => [],
    // What Ending waits for on Cascade: the driver's answer to each of its operations, settling
    // the last answer with the recognition stream's finalization included.
    debts: () => {
      const commands = sim.commands();

      return commandDebts(sentBy(sim), restarts, (index) => {
        const command = commands[index];

        if (command?.op !== "ending") return null;
        const paidAfter = endingAnswered.get(command.directiveId) ?? null;

        return {
          what: cascadeLabel(command),
          paidAfter,
        };
      });
    },
    playback: () =>
      cascade
        .outputs()
        .flatMap((output) =>
          output.endsAt === null || output.cancelled
            ? []
            : [{ outputId: output.outputId, endsAt: output.endsAt }],
        ),
    fed: () => [...fed],
    observed: () => ({
      speech,
      calls,
      setting: interruption,
      outputs: cascade.outputs(),
      passes: sim.passes(),
    }),
  };
}

/** The words of an output heard by `at`: each word whose middle played, all without timestamps. */
function heardBy(output: FakeOutput, at: number): string {
  if (output.startsAt === null || output.startsAt > at) return "";

  if (!output.timestamps) return output.text ?? "";

  return output.words
    .filter(({ startMs, endMs }) => (startMs + endMs) / 2 <= at - (output.startsAt ?? at))
    .map(({ text }) => text)
    .join(" ");
}

/** Each command the Run sent, with the index of the pass that sent it and when. */
function commandsOf(observed: CascadeObserved) {
  return observed.passes.flatMap((pass, index) =>
    pass.commands.map((command) => ({ command, index, at: pass.at })),
  );
}

/** The invariants of Cascade alone, by name. */
export const cascadeInvariants = {
  /**
   * Invariant 8 · allowed, speech over the agent while live counts and cuts every output playing
   * at once, filed cut; not allowed, the Runtime cuts nothing for speech, and speech over an output
   * in flight is filed ignored and never heard by the Design, whether it starts a commit or
   * continues one the world took as counted.
   */
  interruption_enforcement: {
    check: (trace) => {
      const { speech, setting } = trace.observed;
      const final = trace.final;
      const overAgent = speech.filter(({ phase, over }) => phase === "live" && over);
      // A commit is ignored or not from its speech's start, judged there: speech that continues an
      // ignored commit adds nothing. Speech over the agent that continues a commit taken as
      // counted is judged as if it started it: it must not make that commit a turn.
      const judgedOverAgent = overAgent.filter(({ continued, ignored }) => !continued || !ignored);

      if (setting === "allowed") {
        const ignored = participantEntries(final).find((entry) => entry.ignored);

        if (ignored !== undefined)
          return `interruption is allowed, yet ${ignored.commitId} was filed ignored`;

        return firstFailure(overAgent, ({ commitId, playing, stopped }) =>
          firstFailure(playing, (outputId) => {
            const allowed = `interruption is allowed, yet ${commitId}, spoken over ${outputId} while live,`;

            if (!stopped.includes(outputId)) return `${allowed} had the Runtime leave it playing`;

            return agentEntry(final, outputId)?.cut === true
              ? null
              : `${allowed} left it uncut in the Record`;
          }),
        );
      }

      const cutForSpeech = firstFailure(trace.passes, (passRecord, index) =>
        passRecord.pass.report.event === "participant_started_speaking" && passRecord.stopped
          ? `${passName(passRecord, index)}: interruption is not allowed, yet the Runtime cut the agent when speech started`
          : null,
      );

      if (cutForSpeech !== null) return cutForSpeech;

      return firstFailure(judgedOverAgent, ({ commitId }) => {
        const leaked = `${commitId}, spoken over the agent while live with interruption not allowed`;

        if (participantEntry(final, commitId)?.ignored === false)
          return `${leaked}, was filed as a participant turn`;

        const heardBy = trace.passes.findIndex(
          ({ before, pass }) =>
            pass.report.stages.includes("S2") &&
            JSON.stringify(participantEntry(before, commitId)) !==
              JSON.stringify(participantEntry(pass.stored, commitId)) &&
            participantEntry(pass.stored, commitId)?.ignored === false,
        );

        const heard = trace.passes[heardBy];

        return heard === undefined
          ? null
          : `${passName(heard, heardBy)}: the Design heard ${leaked}`;
      });
    },
  },

  /**
   * Invariant 8 · not allowed, a recognition stream opens while live only once every output asked
   * for before it was cut, or played to its end at least the cushion (150 ms) before, as the fake's
   * playhead says (`GateOpen`).
   */
  gate_opens_after_playback: {
    check: (trace) => {
      if (trace.observed.setting === "allowed") return null;
      const outputs = trace.observed.outputs;
      const asked: string[] = [];
      const cutIds = new Set<string>();

      return firstFailure(commandsOf(trace.observed), ({ command, index, at }) => {
        if (command.op === "respond" || command.op === "say") asked.push(command.outputId);

        if (command.op === "cancel_output") cutIds.add(command.outputId);

        if (command.op !== "listen") return null;
        const passRecord = trace.passes[index];

        if (passRecord === undefined || passRecord.pass.stored.lifecycle.phase !== "live")
          return null;

        return firstFailure(asked, (outputId) => {
          if (cutIds.has(outputId)) return null;
          const output = outputs.find((candidate) => candidate.outputId === outputId);
          const endsAt = output?.endsAt ?? null;

          if (output?.spoken === true && (endsAt === null || endsAt + shortestCushionMs <= at))
            return null;

          return `${passName(passRecord, index)}: a recognition stream opened while ${outputId} ${
            output?.spoken === true ? `played until ${String(endsAt)} ms` : "was still in flight"
          }`;
        });
      });
    },
  },

  /**
   * Invariant 8 · a cut output is filed with the words heard by its cut: each word whose middle had
   * played by the playhead, by its speech's timestamps, or its whole text when its speech gave none,
   * and nothing when its audio had not started.
   */
  cut_keeps_words_heard: {
    check: (trace) => {
      const { outputs } = trace.observed;
      const commands = commandsOf(trace.observed);

      return firstFailure(trace.final.record.transcript, (entry) => {
        if (entry.role !== "agent" || !entry.cut) return null;
        const output = outputs.find((candidate) => candidate.outputId === entry.outputId);
        const cutAt = commands.find(
          ({ command }) => command.op === "cancel_output" && command.outputId === entry.outputId,
        )?.at;

        if (output === undefined || cutAt === undefined) return null;
        const expected = heardBy(output, cutAt);

        return entry.text === expected
          ? null
          : `${entry.outputId}, cut at ${String(cutAt)} ms, was filed with "${entry.text}" rather than "${expected}"`;
      });
    },
  },

  /**
   * The conversation each reply asks the model with agrees with the Record: the agent's words in
   * it are the words the Record filed for its outputs, played or cut, in order, and the
   * participant's are its counted turns' words, each turn on its own, in order. Each observation
   * asks the decision model with the active step's part of it alone (the maintainer's decision of
   * 2026-12-24): the words the Record held, by the pass that asked it, under the step it filed the
   * participant's last counted turn under, the agent's and the participant's, each in order, and
   * nothing of an earlier step.
   */
  history_agrees_with_record: {
    check: (trace) => {
      const spoken = (entries: readonly TranscriptEntry[], role: "agent" | "participant") =>
        entries.flatMap((entry) =>
          entry.role === role &&
          entry.text.trim() !== "" &&
          (entry.role === "agent" || !entry.ignored)
            ? [entry]
            : [],
        );
      const filed = trace.final.record.transcript;
      const agent = spoken(filed, "agent").map(({ text }) => text);
      const participant = spoken(filed, "participant").map(({ text }) => text);

      return firstFailure(commandsOf(trace.observed), ({ command, index, at }) => {
        if (command.op !== "respond" && command.op !== "observe") return null;
        const history = command.request.history;
        const said = (role: "agent" | "participant") =>
          history.filter((turn) => turn.role === role).map(({ text }) => text);

        if (command.op === "respond") {
          const agrees = (asked: readonly string[], kept: readonly string[]) =>
            asked.every((text, position) => kept[position] === text);

          return agrees(said("agent"), agent) && agrees(said("participant"), participant)
            ? null
            : `pass ${String(index)} at ${String(at)} ms: ${command.outputId} asked the model with a conversation the Record does not hold`;
        }

        const held = trace.observed.passes[index]?.stored.record.transcript ?? [];
        const step = spoken(held, "participant").at(-1)?.step ?? null;
        const onStep = (role: "agent" | "participant") =>
          spoken(held, role).flatMap((entry) => (entry.step === step ? [entry.text] : []));
        const same = (asked: readonly string[], kept: readonly string[]) =>
          asked.length === kept.length && asked.every((text, position) => kept[position] === text);

        return same(said("agent"), onStep("agent")) &&
          same(said("participant"), onStep("participant"))
          ? null
          : `pass ${String(index)} at ${String(at)} ms: ${command.observationId} asked the decision model with a conversation other than step ${String(step)}'s in the Record`;
      });
    },
  },

  /**
   * A reply asked for before the participant said anything offers the model no tool, so the model
   * cannot end the call before it starts (#114, which Cascade had too): the conversation its
   * request carries holds no words of the participant's, which `history_agrees_with_record` holds
   * to the Record.
   */
  opening_offers_no_tools: {
    check: (trace) =>
      firstFailure(commandsOf(trace.observed), ({ command, index, at }) => {
        if (command.op !== "respond") return null;
        const { history, tools: offered } = command.request;

        return offered.length > 0 && history.every((turn) => turn.role !== "participant")
          ? `pass ${String(index)} at ${String(at)} ms: ${command.outputId} offered ${offered
              .map(({ name }) => name)
              .join(", ")} before the participant said anything`
          : null;
      }),
  },

  /**
   * Speech that counts while live, whatever the interruption, cancels the observation awaited at
   * once: its answers would judge a turn the participant is still adding to. Speech the Run
   * ignores, over the agent while interruption is not allowed, cancels nothing.
   */
  speech_cancels_observation: {
    check: (trace) =>
      firstFailure(trace.observed.speech, ({ commitId, phase, ignored, awaited, cancelled }) => {
        if (phase !== "live" || awaited === null || ignored || cancelled) return null;

        return `${commitId}, which counts, started while ${awaited} was awaited, yet the Runtime did not cancel it`;
      }),
  },

  /**
   * A `finish` call while live closes the Run when the reply that made it was offered it and the
   * Runtime had not cut it.
   */
  offered_finish_closes: {
    check: (trace) =>
      firstFailure(trace.observed.calls, ({ outputId, tool, phase, after, offered, uncut }) =>
        tool === "finish" && phase === "live" && offered && uncut && after === "live"
          ? `${outputId}'s finish call, which its request offered, left the Run live`
          : null,
      ),
  },
} satisfies Readonly<Record<string, Invariant<CascadeObserved>>>;

type CascadePairing = Pairing<CascadeAction, CascadeAnswers, CascadeObserved>;

function pairingOf<State, Input, Timer>(
  name: string,
  design: Design<State, Input, Timer>,
  input: DesignInput,
  closing: ClosingPlan,
  interruption: Interruption = "not_allowed",
): CascadePairing {
  return {
    execution: "Cascade",
    design: name,
    run: (history) =>
      record(cascadeWorld(design, input, interruption, history.answers), history, closing),
  };
}

/**
 * Provider-led, as the catalog runs it on Cascade: without a farewell and with one, each with
 * interruption not allowed, and with a farewell, interruption allowed. Ordered steps has pairings
 * of its own (`orderedStepsPairings`).
 */
export const cascadePairings: readonly CascadePairing[] = [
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

/** The ordered-steps sample without its farewell. */
const orderedWithoutFarewell: DesignInput = Object.fromEntries(
  Object.entries(orderedSteps).filter(([key]) => key !== "farewell"),
);

/**
 * Ordered steps, as the catalog runs it on Cascade alone, over its own histories: without a
 * farewell, interruption not allowed, and with one, interruption allowed.
 */
export const orderedStepsPairings: readonly CascadePairing[] = [
  pairingOf(
    "Ordered steps without farewell",
    orderedStepsDesign,
    shortened(orderedWithoutFarewell),
    { capMs: defaultClosingCapMs, farewell: false },
  ),
  pairingOf(
    "Ordered steps with farewell, interruption allowed",
    orderedStepsDesign,
    shortened(orderedSteps, 8_000),
    { capMs: 8_000, farewell: true },
    "allowed",
  ),
];
