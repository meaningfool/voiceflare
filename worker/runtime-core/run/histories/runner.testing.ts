/**
 * Test support: the property-based oracle's shared runner, whatever the execution. A history is a
 * sequence of actions, generated with `effect/Arbitrary`, that a world turns into what the Run's
 * drivers, browser, clock and Runtime would deliver: events the route table admits, clock advances
 * to the next due timer, and restarts. A world runs one design on one execution through the
 * simulated host, with the execution's own driver message sequences and a fake provider that
 * answers what Carry out sends.
 *
 * The actions are of two kinds. The lifecycle's own, here, hold for every execution: the browser's
 * audio is ready, the participant presses Stop, the browser reports its presence, the clock
 * advances, the Runtime restarts, and a delivery attempt is answered. Each execution brings the
 * rest, `Action<ExecAction>`, which feed only what its drivers deliver, and weighs them with the
 * lifecycle's in its own histories (`histories`).
 *
 * Most histories start with the Run live. After the generated actions, the history winds down:
 * its generated ending (nothing, Stop, a restart or a provider failure, at once or once the Run is
 * closing) acts on a Run still running; then the provider keeps answering and playing, the clock
 * keeps advancing and every delivery attempt is answered, until nothing is left to happen.
 *
 * The trace keeps every pass with the stored state before and after it, and every restart, so the
 * invariants can be checked over it after the fact (`coreInvariants.testing.ts`, and each
 * execution's own). `falsify` checks one over seeded runs of generated histories and shrinks what
 * breaks it to a counterexample.
 *
 * Piece: run (test support)
 * Implements: none
 */
import { Arbitrary, Effect, Match, Schema } from "effect";
import type { DesignInput } from "../../catalog.ts";
import type { DeliveryOutcome } from "../../lifecycle/lifecycle.ts";
import type { Phase } from "../../lifecycle/phases.ts";
import type { TranscriptEntry } from "../../record/record.ts";
import type { DeliveredResult } from "../../record/result.ts";
import type { OutsideEvent } from "../events.ts";
import type { Stored } from "../pass.ts";
import type { Simulation, SimulatedPass } from "../simulation.testing.ts";

// Actions

/** What happens to a Run whatever its execution. */
type LifecycleAction =
  | Readonly<{ kind: "audio_ready" }>
  | Readonly<{ kind: "stop" }>
  | Readonly<{ kind: "presence"; report: "present" | "absent" | "silent" }>
  /** The clock advances to the next due timer, if one is set. */
  | Readonly<{ kind: "advance" }>
  | Readonly<{ kind: "restart"; downtimeMs: number }>
  /** The outcome of the delivery attempt in flight, if one is. */
  | Readonly<{ kind: "delivery"; outcome: DeliveryOutcome }>;

const lifecycleKinds: ReadonlySet<string> = new Set<LifecycleAction["kind"]>([
  "audio_ready",
  "stop",
  "presence",
  "advance",
  "restart",
  "delivery",
]);

/**
 * An execution's own action, which feeds what its drivers deliver: its kind is none of the
 * lifecycle's.
 */
type ExecutionAction = Readonly<{ kind: string }>;

/** An action of a history on an execution: the lifecycle's, or the execution's own. */
export type Action<ExecAction extends ExecutionAction> = LifecycleAction | ExecAction;

function isLifecycle<ExecAction extends ExecutionAction>(
  action: Action<ExecAction>,
): action is LifecycleAction {
  return lifecycleKinds.has(action.kind);
}

/** The item of a list an action's argument picks. */
export function pick<Item>(items: readonly Item[], index: number): Item {
  const item = items[index % items.length];

  if (item === undefined) throw new Error("nothing to pick from");

  return item;
}

const reports = ["present", "absent", "silent"] as const;

/** No downtime; past the presence grace and the time limit; past delivery's limit. */
const downtimes = [0, 20_000, 45_000] as const;
const deliveryOutcomes = ["delivered", "temporary_failure", "permanent_refusal"] as const;

/** The lifecycle's actions, each made from the argument that picks its details. */
export const lifecycle = {
  audioReady: (): LifecycleAction => ({ kind: "audio_ready" }),
  stop: (): LifecycleAction => ({ kind: "stop" }),
  presence: (arg: number): LifecycleAction => ({ kind: "presence", report: pick(reports, arg) }),
  advance: (): LifecycleAction => ({ kind: "advance" }),
  restart: (arg: number): LifecycleAction => ({
    kind: "restart",
    downtimeMs: pick(downtimes, arg),
  }),
  delivery: (arg: number): LifecycleAction => ({
    kind: "delivery",
    outcome: pick(deliveryOutcomes, arg),
  }),
};

/**
 * How often an action is generated, out of the total of its execution's table, and how its
 * argument, from 0 to 5, picks its details.
 */
export type Weighted<Generated> = readonly [number, (arg: number) => Generated];

// Histories

const endings = ["none", "stop", "restart", "failure"] as const;

/**
 * How the history ends a Run the actions left active: nothing (the time limit and the closing
 * play out), Stop, a restart or a provider failure; at once, or once the Run is closing.
 */
type Ending = Readonly<{ act: (typeof endings)[number]; at: "now" | "closing" }>;

/** How far the Run gets before the generated actions: most histories start live. */
type Opening = "live" | "connected" | "none";

export type History<ExecAction extends ExecutionAction, Answers> = Readonly<{
  opening: Opening;
  actions: readonly Action<ExecAction>[];
  ending: Ending;
  /** The outcomes of the delivery attempts while winding down, in turn; then temporary failures. */
  settle: readonly DeliveryOutcome[];
  /** How the provider answers what the history leaves to it, the same way all along. */
  answers: Answers;
}>;

/** An execution's generated histories, and how a counterexample names the provider's answers. */
export type Histories<ExecAction extends ExecutionAction, Answers> = Readonly<{
  arbitrary: Arbitrary.Arbitrary<History<ExecAction, Answers>>;
  describeAnswers(answers: Answers): string;
}>;

const smallInt = (maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum })));

/**
 * An execution's histories: its actions and the lifecycle's, as its table weighs them, and how its
 * provider answers. The table's first action is the most frequent and harmless, so shrinking a
 * roll towards zero removes harm.
 */
export function histories<ExecAction extends ExecutionAction, Answers>(
  spec: Readonly<{
    actions: readonly Weighted<Action<ExecAction>>[];
    answers: Arbitrary.Arbitrary<Answers>;
    describeAnswers(answers: Answers): string;
  }>,
): Histories<ExecAction, Answers> {
  const totalWeight = spec.actions.reduce((sum, [weight]) => sum + weight, 0);

  const actionOf = (roll: Readonly<{ roll: number; arg: number }>): Action<ExecAction> => {
    let remaining = roll.roll;

    for (const [weight, make] of spec.actions) {
      if (remaining < weight) return make(roll.arg);
      remaining -= weight;
    }

    throw new Error(`roll ${String(roll.roll)} is out of range`);
  };

  const Roll = Schema.Struct({
    roll: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: totalWeight - 1 })),
    arg: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  });

  return {
    arbitrary: Arbitrary.all({
      opening: Arbitrary.map(smallInt(5), (roll): Opening =>
        roll < 4 ? "live" : roll === 4 ? "connected" : "none",
      ),
      actions: Arbitrary.array(Arbitrary.map(Arbitrary.schema(Roll), actionOf), {
        maxLength: 60,
      }),
      ending: Arbitrary.map(smallInt(7), (roll) => ({
        act: pick(endings, roll),
        at: roll < 4 ? ("closing" as const) : ("now" as const),
      })),
      settle: Arbitrary.array(Arbitrary.schema(Schema.Literals(deliveryOutcomes)), {
        maxLength: 3,
      }),
      answers: spec.answers,
    }),
    describeAnswers: spec.describeAnswers,
  };
}

/** The histories with every action of one kind removed: what feeds a message is gone. */
export function historiesWithout<ExecAction extends ExecutionAction, Answers>(
  generated: Histories<ExecAction, Answers>,
  kind: Action<ExecAction>["kind"],
): Histories<ExecAction, Answers> {
  return {
    ...generated,
    arbitrary: Arbitrary.map(generated.arbitrary, (history) => ({
      ...history,
      actions: history.actions.filter((action) => action.kind !== kind),
    })),
  };
}

// What the histories feed of each message an execution's drivers deliver

/**
 * How the histories feed a message type: the action, or the fake provider's answer, that feeds
 * it, and the variants of it each fuzz run must feed, when it has several; or why no history feeds
 * it. An execution's coverage table has one entry per type its drivers deliver, which the compiler
 * holds to its raw messages.
 */
export type Coverage =
  | Readonly<{ fedBy: string; variants?: readonly string[] }>
  | Readonly<{ outOfScope: string }>;

/**
 * The variants the coverage table expects that no history fed, and those fed that it does not
 * name.
 */
export function uncovered<Type extends string>(
  table: { readonly [Key in Type]: Coverage },
  fed: Iterable<string>,
): Readonly<{ missing: readonly string[]; unexpected: readonly string[] }> {
  const entries: readonly (readonly [string, Coverage])[] = Object.entries(table);
  const expected = entries.flatMap(([type, coverage]) =>
    "outOfScope" in coverage
      ? []
      : (coverage.variants?.map((variant) => `${type} · ${variant}`) ?? [type]),
  );
  const seen = new Set(fed);

  return {
    missing: expected.filter((variant) => !seen.has(variant)),
    unexpected: [...seen].filter((variant) => !expected.includes(variant)).sort(),
  };
}

// Worlds: one design on one execution, through the simulated host

/** The simulated host, without what depends on the execution's raw messages. */
type Host<Command> = Pick<
  Simulation<never, Command>,
  "now" | "stored" | "passes" | "commands" | "deliveries" | "send" | "advance" | "presence"
>;

/** A reply the provider cut on its own, as it says. */
export type ProviderCutSeen = Readonly<{
  /** The reply's id, as the Record's replies name it, or its output's if the provider gives none. */
  replyId: string;
  /** Whether the Runtime had already asked to cancel the reply or clear what played. */
  runtimeFirst: boolean;
}>;

/**
 * A reply the provider cut on a command the Runtime sent, as it says. A command that names no
 * reply, such as a clear of whatever plays when it arrives, may cut a reply that started after it
 * was sent, in a pass after the one that sent it.
 */
type CommandedCutSeen = Readonly<{
  /** The reply's id, as the Record's replies name it. */
  replyId: string;
  /** The index of the pass that sent the command: -1 for one sent as the Run was created. */
  sentInPass: number;
  /** The reply whose audio played when the Runtime sent the command, as the provider says, if any. */
  playingWhenSent: string | null;
}>;

/**
 * Something the provider owed the Run, as the fake provider says: an answer to a command the
 * Runtime sent, or something it said it would still deliver, such as a transcript of speech it
 * committed. It is owed from the moment it became so until it was paid, or could no longer be: its
 * connection gone, or the Runtime restarted with the session that owed it. Moments count the
 * Run's passes: a debt is owed at pass `n` when `from <= n` and `until` is null or above `n`.
 */
export type Debt = Readonly<{
  /** What is owed, as a short label. */
  what: string;
  /** How many passes had run when it became owed. */
  from: number;
  /** How many passes had run when it was paid or could no longer be; null while owed. */
  until: number | null;
}>;

/** Whether the debt was owed once `passes` passes had run. */
export function owedAt(debt: Debt, passes: number): boolean {
  return debt.from <= passes && (debt.until === null || debt.until > passes);
}

/**
 * For each command the simulated host sent, in order, the index of the pass that sent it: -1 for
 * those sent as the Run was created.
 */
export function sentBy(host: Pick<Host<unknown>, "passes" | "commands">): readonly number[] {
  const fromPasses = host.passes().flatMap((pass, index) => pass.commands.map(() => index));

  return [
    ...Array.from({ length: host.commands().length - fromPasses.length }, () => -1),
    ...fromPasses,
  ];
}

/**
 * The debts of the commands a fake provider owes an answer to: `owes` says, by the command's
 * index, what it owes and after how many passes it was paid, or null for a command that owes
 * nothing. A command sent before a restart can no longer be paid once the Runtime restarted: the
 * session that owed it is gone (`restarts`, the number of passes run before each).
 */
export function commandDebts(
  sent: readonly number[],
  restarts: readonly number[],
  owes: (command: number) => Readonly<{ what: string; paidAfter: number | null }> | null,
): readonly Debt[] {
  return sent.flatMap((pass, command) => {
    const owed = owes(command);

    if (owed === null) return [];
    const lost = restarts.find((restart) => restart > pass) ?? null;
    const ends = [owed.paidAfter, lost].filter((end): end is number => end !== null);

    return [
      { what: owed.what, from: pass + 1, until: ends.length === 0 ? null : Math.min(...ends) },
    ];
  });
}

/** An output the page played, and when its playhead says its audio ended, as the fake says. */
type PlaybackSeen = Readonly<{ outputId: string; endsAt: number }>;

/**
 * One design on one execution, with the execution's fake provider: what the runner needs to drive
 * it, and what the invariants need to judge it by outside witnesses. `Observed` is what the
 * execution's own invariants read besides.
 */
export interface World<Command, ExecAction extends ExecutionAction, Observed> {
  host: Host<Command>;
  /** The time of the next clock item, stored or in memory, or null. */
  nextDue(): number | null;
  phase(): Phase;
  /** The actions that take a Run connected, and live, before a history's own. */
  opening: Readonly<{
    connected: readonly Action<ExecAction>[];
    live: readonly Action<ExecAction>[];
  }>;
  /** The execution's own action. */
  act(action: ExecAction): void;
  /** The provider's connection fails, as a history's ending may have it. */
  fail(): void;
  /** While winding down: the provider answers, produces, finishes and plays what it was asked. */
  carryOn(): void;
  /** The Runtime restarts: the lost session sends nothing more, its commands go unanswered. */
  restart(downtimeMs: number): void;
  /** Whether the command carries out a decided step: it asks for speech. */
  speaks(command: Command): boolean;
  /** Whether the command cuts the agent: it cancels a reply or clears what plays. */
  stops(command: Command): boolean;
  /** The replies the provider cut on its own, as it says, so far. */
  providerCuts(): readonly ProviderCutSeen[];
  /** The replies the provider cut on a command the Runtime sent, as it says, so far. */
  commandedCuts(): readonly CommandedCutSeen[];
  /** What the provider owed the Run, as it says, so far: the witness of what Ending waits for. */
  debts(): readonly Debt[];
  /** The outputs the page played, with when the playhead says each one's audio ended, so far. */
  playback(): readonly PlaybackSeen[];
  /** The variants of the raw messages fed so far, as the coverage table names them. */
  fed(): readonly string[];
  /** What the execution's own invariants read, as it stands. */
  observed(): Observed;
}

/** What the plan says of a Run's closing: how long it may last, and whether it says a farewell. */
export type ClosingPlan = Readonly<{ capMs: number; farewell: boolean }>;

/** One design, with its input and closing, on one execution. */
export type Pairing<ExecAction extends ExecutionAction, Answers, Observed> = Readonly<{
  execution: string;
  design: string;
  run(history: History<ExecAction, Answers>): Trace<Observed>;
}>;

/**
 * A sample input with durations generated advances reach: a 20 s time limit and, when given, a
 * closing cap; without one the closing keeps its 45 s default.
 */
export function shortened(input: DesignInput, maximumClosingDurationMs?: number): DesignInput {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error("the sample is not an object");
  const closing = maximumClosingDurationMs === undefined ? {} : { maximumClosingDurationMs };

  return { ...input, durationMs: 20_000, ...closing };
}

/** The closing cap when the input sets none: 45 s, as the plan's defaults say. */
export const defaultClosingCapMs = 45_000;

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

type RestartRecord = Readonly<{
  /** The number of passes before the restart. */
  passIndex: number;
  /** What the restarted Runtime reads: the last write. */
  stored: Stored;
}>;

export type Trace<Observed> = Readonly<{
  passes: readonly PassRecord[];
  restarts: readonly RestartRecord[];
  deliveries: readonly DeliveredResult[];
  final: Stored;
  /** Whether the Run was still active after the history wound down: it did not end. */
  stuck: boolean;
  /** An exception the core or the world threw, if any. */
  thrown: string | null;
  closing: ClosingPlan;
  /** The replies the provider cut on its own, as it says. */
  providerCuts: readonly ProviderCutSeen[];
  /** The replies the provider cut on a command the Runtime sent, as it says. */
  commandedCuts: readonly CommandedCutSeen[];
  /** What the provider owed the Run, as it says. */
  debts: readonly Debt[];
  /** The outputs the page played, with when the playhead says each one's audio ended. */
  playback: readonly PlaybackSeen[];
  /** The variants of the raw messages the world fed, as the coverage table names them. */
  fed: readonly string[];
  /** What the execution's own invariants read. */
  observed: Observed;
}>;

const windDownLimit = 200;

/** The phases in which the Run is still running. */
export const active: readonly Phase[] = ["starting", "live", "closing"];

/** Runs the history in the world and keeps its trace. */
export function record<Command, ExecAction extends ExecutionAction, Answers, Observed>(
  world: World<Command, ExecAction, Observed>,
  history: History<ExecAction, Answers>,
  closing: ClosingPlan,
): Trace<Observed> {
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

  const act = (action: Action<ExecAction>) => {
    if (!isLifecycle(action)) return world.act(action);

    switch (action.kind) {
      case "audio_ready":
        return send({ source: "browser", kind: "browser_audio_ready" });
      case "stop":
        return send({ source: "browser", kind: "stop", cause: "participant_stopped" });
      case "presence":
        return sim.presence(
          action.report === "silent" ? null : { mediaPresent: action.report === "present" },
        );
      case "advance":
        return advance();
      case "restart":
        flush();
        // The attempt in flight is lost with the Runtime; the restart delivers again.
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
      Match.when("none", (): readonly Action<ExecAction>[] => []),
      Match.when("connected", () => world.opening.connected),
      Match.orElse(() => world.opening.live),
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
        Match.value(history.ending.act).pipe(
          Match.when("restart", () => act({ kind: "restart", downtimeMs: 0 })),
          Match.when("stop", () => act({ kind: "stop" })),
          Match.orElse(() => world.fail()),
        );
        flush();
        continue;
      }

      world.carryOn();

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
    closing,
    providerCuts: world.providerCuts(),
    commandedCuts: world.commandedCuts(),
    debts: world.debts(),
    playback: world.playback(),
    fed: world.fed(),
    observed: world.observed(),
  };
}

// Reading a trace

/** What is wrong with a trace, or null: one law the invariants state, judged over the trace. */
export type Invariant<Observed> = Readonly<{ check(trace: Trace<Observed>): string | null }>;

export const json = (
  value: Stored | DeliveredResult | TranscriptEntry | readonly string[] | string | undefined,
) => JSON.stringify(value);

type AgentEntry = Extract<TranscriptEntry, { role: "agent" }>;
type ParticipantEntry = Extract<TranscriptEntry, { role: "participant" }>;

/** The Record's entry of an agent output, if it has one. */
export function agentEntry(stored: Stored, outputId: string): AgentEntry | undefined {
  return stored.record.transcript
    .flatMap((entry) => (entry.role === "agent" ? [entry] : []))
    .find((entry) => entry.outputId === outputId);
}

/** The Record's entry of a participant commit, if it has one. */
export function participantEntry(stored: Stored, commitId: string): ParticipantEntry | undefined {
  return participantEntries(stored).find((entry) => entry.commitId === commitId);
}

export function participantEntries(stored: Stored): readonly ParticipantEntry[] {
  return stored.record.transcript.flatMap((entry) => (entry.role === "participant" ? [entry] : []));
}

/** The Record's entry of the output a reply produced words for, if its words reached it. */
export function replyEntry(stored: Stored, replyId: string): AgentEntry | undefined {
  const outputId = stored.record.replies.find((reply) => reply.replyId === replyId)?.outputId;

  return outputId === undefined ? undefined : agentEntry(stored, outputId);
}

export function firstFailure<Item>(
  items: readonly Item[],
  failure: (item: Item, index: number) => string | null,
): string | null {
  for (const [index, item] of items.entries()) {
    const found = failure(item, index);

    if (found !== null) return found;
  }

  return null;
}

export function passName(record: PassRecord, index: number): string {
  return `pass ${String(index)} (${String(record.pass.report.event)} at ${String(record.pass.at)} ms)`;
}

// Falsifying an invariant

/**
 * The fuzz runs: how many, and the seed that makes a failure reproduce; and, when they are checked
 * in parts, each a test of its own, which part: of `count` parts, the runs whose index, divided by
 * `count`, leaves `index`.
 */
export type Runs = Readonly<{
  runs: number;
  seed: number;
  part?: Readonly<{ index: number; count: number }>;
}>;

/**
 * The variants of the raw messages fed over the seeded runs of the generated histories on the
 * pairing, as the coverage table names them: the same histories `falsify` checks.
 */
export function fedVariants<ExecAction extends ExecutionAction, Answers, Observed>(
  generated: Histories<ExecAction, Answers>,
  pairing: Pairing<ExecAction, Answers, Observed>,
  options: Omit<Runs, "part">,
): Effect.Effect<ReadonlySet<string>> {
  const fed = new Set<string>();

  return Arbitrary.checkEffect(
    generated.arbitrary,
    (history) => {
      for (const variant of pairing.run(history).fed) fed.add(variant);

      return true;
    },
    { runs: options.runs, seed: options.seed, size: 40 },
  ).pipe(Effect.as(fed));
}

/** What is wrong with the history under the invariant on this pairing, or null. */
function violation<ExecAction extends ExecutionAction, Answers, Observed>(
  pairing: Pairing<ExecAction, Answers, Observed>,
  invariant: Invariant<Observed>,
  history: History<ExecAction, Answers>,
): string | null {
  const trace = pairing.run(history);

  if (trace.thrown !== null) return `the history threw: ${trace.thrown}`;

  return invariant.check(trace);
}

/** Whether the runs check the run of this index: each of them, or a part's own. */
function checks(options: Runs, index: number): boolean {
  return options.part === undefined || index % options.part.count === options.part.index;
}

/**
 * Checks the invariant over the generated histories on the pairing; succeeds with the failure,
 * with the shrunk history and what is wrong with it, or with null. Runs are seeded, so a failure
 * reproduces. A part of the runs generates the same histories as all of them, in the same order,
 * and checks only its own: the parts together check each history once.
 */
export function falsify<ExecAction extends ExecutionAction, Answers, Observed>(
  generated: Histories<ExecAction, Answers>,
  pairing: Pairing<ExecAction, Answers, Observed>,
  invariant: Invariant<Observed>,
  options: Runs,
): Effect.Effect<string | null> {
  return Effect.suspend(() => {
    // The runs come one at a time, in order; once one fails, shrinking checks every history it
    // tries.
    let run = 0;
    let failed = false;
    const holds = (history: History<ExecAction, Answers>) => {
      run += 1;
      if (!failed && !checks(options, run - 1)) return true;
      const held = violation(pairing, invariant, history) === null;

      failed ||= !held;

      return held;
    };

    return Arbitrary.checkEffect(generated.arbitrary, holds, {
      runs: options.runs,
      seed: options.seed,
      size: 40,
      maxShrinks: 400,
      concurrency: 1,
    }).pipe(
      Effect.map((result) =>
        Match.valueTags(result, {
          // A part knows its runs by counting them, which holds only while the runner hands each
          // run over once: one that handed over more, or fewer, fails here and not unseen.
          Passed: () =>
            run === options.runs
              ? null
              : `${pairing.execution} · ${pairing.design}: the runner handed over ${String(run)} histories for ${String(options.runs)} runs, so counting them no longer says which run each is`,
          Falsified: (falsified) => {
            const shrunk = falsified.shrunkInput;

            return [
              `${pairing.execution} · ${pairing.design}: ${String(violation(pairing, invariant, shrunk))}`,
              `opening: ${shrunk.opening}`,
              `actions: ${json(shrunk.actions.map((action) => describe(action)))}`,
              `ending: ${shrunk.ending.act} ${shrunk.ending.at === "now" ? "now" : "once closing"}`,
              `delivery outcomes while winding down: ${json(shrunk.settle)}`,
              generated.describeAnswers(shrunk.answers),
              `replay: ${falsified.replay}`,
            ].join("\n");
          },
          Exhausted: (other) => Arbitrary.formatCheckFailure(other) ?? other._tag,
          ReplayMismatch: (other) => Arbitrary.formatCheckFailure(other) ?? other._tag,
        }),
      ),
    );
  });
}

function describe(action: Readonly<{ kind: string }>): string {
  const { kind, ...details } = action;
  const values = Object.values(details).map(String);

  return values.length === 0 ? kind : `${kind}(${values.join(", ")})`;
}
