/**
 * Test support: Gemini Live's world for the property-based oracle (`runner.testing.ts`). Its
 * histories feed what the Gemini Live driver delivers, through the fake Gemini driver
 * (`../geminiLive.testing.ts`), and its own invariants judge what only Gemini Live has: tool calls
 * answered before the next prompt, the tools given once the opening is over, a finish call offered
 * closing the Run, interruption enforced over Gemini's own turn handling (Invariant 8), and
 * Gemini's own cuts recorded. For the invariants every execution keeps, it reports what Gemini's
 * driver still owed the Run, an answer to each of Ending's operations, and when each output's
 * audio ended on the page's playhead.
 *
 * The world delivers what Gemini could: a turn's words and audio only while the turn is open, a
 * tool call only from an open turn that started with the session's tools, speech only while the page's audio reaches Gemini, and nothing
 * once the session is lost or the Runtime restarted. Gemini also acts on its own: it starts a
 * reply when it hears a turn end, interrupts its own reply when its session lets speech interrupt,
 * and, as a leak the Runtime must still handle, reports speech during its own turn under
 * `NO_INTERRUPTION`. Gemini answers each history its own way all along (`GeminiAnswers`): in one
 * history in six it starts the turns it was asked for late, within the Runtime's 10 s wait for
 * them, and in one in six past it; in one in six it refuses the tools by closing its session, and
 * in one in six it streams
 * its turns' words without their audio; and its session, when it fails, ends with any of the codes
 * the driver reports. Every message type the driver delivers is in a coverage table the compiler
 * holds to `GeminiLiveRaw` (`../histories.typecheck.ts`), and the histories must feed it.
 *
 * Every design runs with interruption not allowed, and one also with it allowed. For Invariant 8
 * the expected values come from what the fake says: whether Gemini's turn was open when the
 * participant spoke, and whether the Runtime had cleared it.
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
import type { GeminiLiveCommand, GeminiLiveRaw } from "../../executions/geminiLive/messages.ts";
import type { Phase } from "../../lifecycle/phases.ts";
import { nextDueAt } from "../clock.ts";
import {
  fakeGemini,
  geminiLabel,
  onGeminiLive,
  type GeminiFaults,
  type GeminiSimulation,
} from "../geminiLive.testing.ts";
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
  type ProviderCutSeen,
  type Weighted,
  type World,
} from "./runner.testing.ts";

type ToolName = "finish" | "unknown_tool";

/** What a history does on Gemini Live besides the lifecycle's actions. */
type GeminiAction =
  /** Gemini's setup completed and the page attached. */
  | Readonly<{ kind: "connect" }>
  /** The driver answers every command sent since it last did. */
  | Readonly<{ kind: "provider" }>
  /** Gemini starts the turn a user turn of text asked for. */
  | Readonly<{ kind: "start" }>
  /** Gemini starts a reply of its own, as at a turn's end. */
  | Readonly<{ kind: "reply" }>
  /** The open turn gets words and audio. */
  | Readonly<{ kind: "produce" }>
  /** The open turn ends. */
  | Readonly<{ kind: "finish" }>
  /**
   * The participant starts speaking; with `leak`, over a reply, which Gemini reports even under
   * `NO_INTERRUPTION`.
   */
  | Readonly<{ kind: "speech"; leak: boolean }>
  /** Gemini takes the participant's turn as ended, with its words or none. */
  | Readonly<{ kind: "turn_end"; words: boolean }>
  /** A turn that has the session's tools calls one. */
  | Readonly<{ kind: "call"; tool: ToolName }>
  /** Gemini cuts its open turn on its own. */
  | Readonly<{ kind: "interrupt" }>
  /** Gemini's session ends without the Run asking. */
  | Readonly<{ kind: "failure" }>;

const tools: readonly ToolName[] = ["finish", "unknown_tool"];

/** How often each action is generated on Gemini Live, lifecycle's included, out of the total. */
const weighted: readonly Weighted<Action<GeminiAction>>[] = [
  [16, () => ({ kind: "provider" })],
  [3, () => ({ kind: "connect" })],
  [3, lifecycle.audioReady],
  [6, () => ({ kind: "start" })],
  [4, () => ({ kind: "reply" })],
  [12, () => ({ kind: "produce" })],
  [8, () => ({ kind: "finish" })],
  [8, (arg) => ({ kind: "speech", leak: arg % 2 === 0 })],
  [8, (arg) => ({ kind: "turn_end", words: arg !== 5 })],
  [7, (arg) => ({ kind: "call", tool: pick(tools, arg) })],
  [10, lifecycle.advance],
  [3, lifecycle.presence],
  [1, lifecycle.stop],
  [1, () => ({ kind: "interrupt" })],
  [1, () => ({ kind: "failure" })],
  [1, lifecycle.restart],
  [2, lifecycle.delivery],
];

/** How Gemini answers a history all along: how it misbehaves, if it does. */
type GeminiAnswers = GeminiFaults;

/** Late, yet within Gemini Live's 10 s wait for a reply to start, as the plan's defaults say. */
const lateReplyMs = 4_000;

/** Past Gemini Live's 10 s wait for a reply to start. */
const overdueReplyMs = 12_000;

/** The codes the driver reports when Gemini's session ends without the Run asking. */
const lostCodes = [
  "gemini_closed_1011",
  "gemini_go_away",
  "gemini_closed_1008",
  "gemini_closed_1006",
  "gemini_closed_0",
] as const;

const roll = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })));

/**
 * Histories on Gemini Live: in one history in six Gemini starts the turns it was asked for late,
 * within the Runtime's wait for them, and in one in six past it; in one in six it refuses the
 * tools, and in one in six its turns' audio never reaches the page.
 * Shrinking a roll towards zero makes Gemini behave.
 */
export const geminiHistories = histories<GeminiAction, GeminiAnswers>({
  actions: weighted,
  answers: Arbitrary.all({
    replyDelayMs: Arbitrary.map(roll, (late) =>
      late === 5 ? overdueReplyMs : late === 4 ? lateReplyMs : 0,
    ),
    refusesTools: Arbitrary.map(roll, (refused) => refused === 5),
    audio: Arbitrary.map(roll, (missing) => missing !== 5),
    lostWith: Arbitrary.map(roll, (code) => pick(lostCodes, code)),
  }),
  describeAnswers: ({ replyDelayMs, refusesTools, audio, lostWith }) =>
    `Gemini starts the turns it was asked for after ${String(replyDelayMs)} ms; tools: ${
      refusesTools ? "refused" : "taken"
    }; turns' audio: ${audio ? "streamed" : "missing"}; a lost session: ${lostWith}`,
});

/** The code the driver reports when Gemini closes its session on the tools it refuses. */
const toolsRefusedCode = "gemini_closed_1007";

/** A message's variant, as the coverage table names it. */
function variantOf(raw: GeminiLiveRaw): string {
  if (raw.type === "session.lost") return `${raw.type} · ${raw.code}`;

  if (raw.type === "model.turn_complete")
    return `${raw.type} · ${raw.playbackEndsAt === null ? "no audio" : "audio"}`;

  return raw.type;
}

/**
 * One entry per message type the Gemini Live driver delivers: a type added to `GeminiLiveRaw`
 * fails to compile until the histories feed it or its entry says why they do not
 * (`histories.typecheck.ts`).
 */
export type GeminiCoverage = { readonly [Type in GeminiLiveRaw["type"]]: Coverage };

export const geminiCoverage: GeminiCoverage = {
  "session.ready": { fedBy: "`connect`, and every opening but none" },
  "session.lost": {
    fedBy:
      "`failure`, and a history that ends with one, with the code its history's answers give; and tools Gemini refuses",
    variants: [...new Set([...lostCodes, toolsRefusedCode])],
  },
  "input.started": { fedBy: "`speech`" },
  "input.ended": { fedBy: "`turn_end`" },
  "input.transcript": { fedBy: "`turn_end` with words" },
  "model.turn": { fedBy: "`start`, `reply`, and winding down" },
  "model.audio": { fedBy: "`produce` on a turn the Runtime opened" },
  "model.transcript": { fedBy: "`produce`" },
  "model.tool_call": { fedBy: "`call`" },
  "model.interrupted": {
    fedBy: "`interrupt`, speech when interruption is allowed, and a prompt during an open turn",
  },
  "model.turn_complete": {
    fedBy: "`finish`, and a turn Gemini cut: with the audio the page played, or none",
    variants: ["audio", "no audio"],
  },
  "ending.answered": { fedBy: "the driver's answer to every Ending operation" },
};

/** A tool call Gemini made, after how many commands, and the phase it found and left. */
type CallSeen = Readonly<{
  callId: string;
  tool: ToolName;
  sentBefore: number;
  phase: Phase;
  after: Phase;
  /** The page played the turn that made it, and neither side had cut it. */
  heard: boolean;
}>;

/** The Runtime gave Gemini's session its tools, as the pass that gave them left the Run. */
type ToolsGiven = Readonly<{
  phase: Phase;
  /** Gemini had ended or cut a turn, or reported speech that counts. */
  openingOver: boolean;
}>;

/** Speech Gemini reported, as the world saw it then. */
type SpeechSeen = Readonly<{
  /** The commit the Runtime gives it: the next `input-<n>`. */
  commitId: string;
  phase: Phase;
  /**
   * Gemini's turn was open, as the fake says, and the Runtime had opened it at the page and not
   * cleared it: a turn the Runtime never opens, as Gemini's reply to speech it ignored, which it
   * mutes, is never heard, so speech during it is not spoken over the agent.
   */
  over: boolean;
  /** The output the open turn played as, if the page played it. */
  playing: string | null;
  /** Whether the Runtime cleared the agent's output as the speech started. */
  stopped: boolean;
  /** Whether the Runtime had given the tools once it heard the speech start. */
  tools: boolean;
}>;

/** A turn Gemini cut on its own, when, and whether the Runtime had cleared it first. */
type CutSeen = ProviderCutSeen & Readonly<{ phase: Phase }>;

export type GeminiObserved = Readonly<{
  calls: readonly CallSeen[];
  given: readonly ToolsGiven[];
  speech: readonly SpeechSeen[];
  cuts: readonly CutSeen[];
  setting: Interruption;
  commands: readonly GeminiLiveCommand[];
}>;

function geminiWorld<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  input: DesignInput,
  interruption: Interruption,
  answers: GeminiAnswers,
): World<GeminiLiveCommand, GeminiAction, GeminiObserved> {
  const simulated = onGeminiLive(design, input, interruption);
  const fed = new Set<string>();
  /** How many passes had run when Gemini's message ended the opening, or null while it has not. */
  let openingOverAt: number | null = null;
  /** How many passes had run when the driver answered each Ending operation, by its directive. */
  const endingAnswered = new Map<string, number>();
  /** How many passes had run before each restart. */
  const restarts: number[] = [];

  const timesGiven = () =>
    simulated.commands().filter((command) => command.op === "tools_on").length;

  /** Whether Gemini's message ends the opening: a turn's end or cut, or speech that counts. */
  const endsOpening = ({ type }: GeminiLiveRaw) =>
    type === "model.turn_complete" ||
    type === "model.interrupted" ||
    (type === "input.started" && (interruption === "allowed" || gemini.open() === null));

  const sim: GeminiSimulation = {
    ...simulated,
    raw(...messages) {
      for (const message of messages) {
        fed.add(variantOf(message));

        if (openingOverAt === null && endsOpening(message))
          openingOverAt = simulated.passes().length;

        if (message.type === "ending.answered" && !endingAnswered.has(message.directiveId))
          endingAnswered.set(message.directiveId, simulated.passes().length);
      }

      simulated.raw(...messages);
    },
  };

  /**
   * Each time the Runtime gave Gemini's session its tools: the phase the pass that gave them left
   * the Run in, and whether Gemini had ended the opening by then.
   */
  const given = (): readonly ToolsGiven[] =>
    sim.passes().flatMap((pass, index) =>
      pass.commands
        .filter((command) => command.op === "tools_on")
        .map(() => ({
          phase: pass.stored.lifecycle.phase,
          openingOver: openingOverAt !== null && openingOverAt <= index,
        })),
    );

  const gemini = fakeGemini(sim, interruption, answers);
  const calls: CallSeen[] = [];
  const speech: SpeechSeen[] = [];
  const cuts: CutSeen[] = [];
  let commits = 0;
  const phase = () => sim.run().stored.lifecycle.phase;

  /** The output the Runtime asked the page to play Gemini's turn as, if it asked. */
  const outputOfTurn = (turn: number): string | null => {
    for (const command of sim.commands())
      if (command.op === "open_output" && command.turn === turn) return command.outputId;

    return null;
  };

  /** Whether the Runtime asked the page to play Gemini's turn. */
  const openedAtPage = (turn: number) => outputOfTurn(turn) !== null;

  /** Whether the Runtime cleared the output among its first `sent` commands. */
  const cleared = (outputId: string, sent = sim.commands().length) =>
    sim
      .commands()
      .slice(0, sent)
      .some((command) => command.op === "cancel_output" && command.outputId === outputId);

  const act = (action: GeminiAction): void => {
    switch (action.kind) {
      case "connect":
        return gemini.ready();
      case "provider":
        return gemini.answer();
      case "start":
        gemini.startTurn(false);

        return;
      case "reply":
        gemini.startTurn(true);

        return;
      case "produce":
        return gemini.produce();
      case "finish":
        return gemini.finish();
      case "speech": {
        // Speech that leaks over the agent waits for a reply to speak over: Gemini starts the one
        // it owes, or one of its own, and speaks a little of it first.
        if (action.leak && gemini.open() === null && gemini.listening()) {
          if (gemini.startTurn(false) === null) gemini.startTurn(true);
          gemini.answer();
          gemini.produce();
        }

        const open = gemini.open();
        const at = phase();
        const sent = sim.commands().length;
        const over =
          open !== null &&
          openedAtPage(open.turn) &&
          !(open.opened !== null && cleared(open.opened));
        const playing = open?.opened ?? null;
        const wasOpen = open !== null && !open.interrupted;

        if (!gemini.speak(action.leak)) return;
        commits += 1;
        speech.push({
          commitId: `input-${String(commits)}`,
          phase: at,
          over,
          playing,
          stopped: sim
            .commands()
            .slice(sent)
            .some((command) => command.op === "cancel_output"),
          tools: timesGiven() > 0,
        });

        // Gemini cut its own turn on hearing it, its session interrupting: the output the Runtime
        // opened it as, whether or not the page had it yet.
        const cutOutput = wasOpen && open.interrupted ? outputOfTurn(open.turn) : null;

        if (cutOutput !== null)
          cuts.push({ replyId: cutOutput, phase: at, runtimeFirst: cleared(cutOutput, sent) });

        return;
      }

      case "turn_end":
        return gemini.endSpeech(action.words ? "<answer>" : null);
      case "call": {
        // A call waits for a turn that has the tools: Gemini gets what the Runtime sent and starts
        // the turn it owes; if that one, or the one open, has none, it ends it and starts another.
        if (gemini.listening()) {
          gemini.answer();
          gemini.startTurn(false);

          if (gemini.open()?.tools !== true) {
            gemini.finish();
            gemini.answer();

            if (gemini.startTurn(false) === null) gemini.startTurn(true);
          }

          gemini.answer();
        }

        const before = phase();
        const sent = sim.commands().length;
        const turn = gemini.open();
        const opened = turn?.opened ?? null;
        const heard = opened !== null && turn?.interrupted === false && !cleared(opened);
        const callId = gemini.call(action.tool);

        if (callId !== null)
          calls.push({
            callId,
            tool: action.tool,
            sentBefore: sent,
            phase: before,
            after: phase(),
            heard,
          });

        return;
      }

      case "interrupt": {
        const open = gemini.open();

        if (open === null || gemini.closed()) return;
        const at = phase();
        const sent = sim.commands().length;
        open.interrupted = true;
        sim.raw({ type: "model.interrupted", turn: open.turn, at: sim.now() });
        gemini.finish();

        const cutOutput = outputOfTurn(open.turn);

        if (cutOutput !== null)
          cuts.push({ replyId: cutOutput, phase: at, runtimeFirst: cleared(cutOutput, sent) });

        return;
      }

      case "failure":
        return gemini.lose();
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
    fail: () => gemini.lose(),
    carryOn() {
      gemini.answer();
      gemini.startTurn(false);
      gemini.answer();
      gemini.produce();
      gemini.finish();
      gemini.answer();
    },
    restart(downtimeMs) {
      restarts.push(sim.passes().length);
      gemini.forget();
      sim.restart(downtimeMs);
    },
    speaks: (command) => command.op === "prompt",
    // Once Gemini cut a turn on its own, the Runtime clears what the page has left of it: that
    // command cuts nothing Gemini had not.
    stops: (command) =>
      command.op === "cancel_output" &&
      !cuts.some(({ replyId, runtimeFirst }) => !runtimeFirst && replyId === command.outputId),
    providerCuts: () => cuts,
    // Gemini Live's only cut, a cancel, names the output it cuts.
    commandedCuts: () => [],
    // What Ending waits for on Gemini Live: the driver's answer to each of its operations.
    debts: () => {
      const commands = sim.commands();

      return commandDebts(sentBy(sim), restarts, (index) => {
        const command = commands[index];

        if (command?.op !== "ending") return null;
        const paidAfter = endingAnswered.get(command.directiveId) ?? null;

        return {
          what: geminiLabel(command),
          paidAfter,
        };
      });
    },
    playback: () =>
      gemini
        .turns()
        .flatMap((turn) =>
          turn.opened !== null && turn.endsAt !== null && !turn.cancelled
            ? [{ outputId: turn.opened, endsAt: turn.endsAt }]
            : [],
        ),
    fed: () => [...fed],
    observed: () => ({
      calls,
      given: given(),
      speech,
      cuts,
      setting: interruption,
      commands: sim.commands(),
    }),
  };
}

/** The invariants of Gemini Live alone, by name. */
export const geminiInvariants = {
  /** Every tool call while live or closing is answered before the next prompt. */
  tool_calls_answered_before_prompt: {
    check: (trace) => {
      const { calls, commands } = trace.observed;

      return firstFailure(calls, (call) => {
        if (call.phase !== "live" && call.phase !== "closing") return null;
        const next = commands.findIndex(
          (command, index) => index >= call.sentBefore && command.op === "prompt",
        );

        if (next === -1) return null;
        const answer = commands.findIndex(
          (command) => command.op === "tool_answer" && command.callId === call.callId,
        );

        return answer !== -1 && answer < next
          ? null
          : `${call.callId}, made while ${call.phase}, was not answered before the next prompt`;
      });
    },
  },

  /**
   * Gemini's session gets its tools once, while live, and never before the opening is over: Gemini
   * ended or cut a turn, or the participant spoke, other than over an agent they may not interrupt.
   * Once such speech starts, it has them, whether or not the opening ever started (#114).
   */
  tools_follow_opening: {
    check: (trace) => {
      const { given, speech, setting } = trace.observed;

      if (given.length > 1) return `the tools were given ${String(given.length)} times`;

      const early = firstFailure(given, ({ phase, openingOver }) =>
        phase === "live" && openingOver
          ? null
          : `the tools were given while ${phase}, the opening ${openingOver ? "over" : "not over"}`,
      );

      return (
        early ??
        firstFailure(speech, ({ commitId, phase, over, tools: had }) =>
          phase !== "live" || had || (over && setting === "not_allowed")
            ? null
            : `${commitId} started while live, yet Gemini had no tools to answer it with`,
        )
      );
    },
  },

  /** A `finish` call while live, from a turn the page plays, closes the Run: it was offered. */
  offered_finish_closes: {
    check: (trace) =>
      firstFailure(trace.observed.calls, ({ callId, tool, phase, after, heard }) =>
        tool === "finish" && phase === "live" && heard && after === "live"
          ? `${callId}, a finish call from a turn that had the tool, left the Run live`
          : null,
      ),
  },

  /**
   * Invariant 8 · allowed, speech over the agent while live counts and clears the output playing
   * at once; not allowed, the Runtime clears nothing for speech, speech over Gemini's open turn is
   * filed ignored, the Design never hears it, and Gemini's reply to it never plays.
   */
  interruption_enforcement: {
    check: (trace) => {
      const { speech, setting } = trace.observed;
      const final = trace.final;
      const overAgent = speech.filter(({ phase, over }) => phase === "live" && over);

      if (setting === "allowed") {
        const ignored = participantEntries(final).find((entry) => entry.ignored);

        if (ignored !== undefined)
          return `interruption is allowed, yet ${ignored.commitId} was filed ignored`;

        return firstFailure(overAgent, ({ commitId, playing, stopped }) => {
          if (playing === null) return null;
          const allowed = `interruption is allowed, yet ${commitId}, spoken over ${playing} while live,`;

          if (!stopped) return `${allowed} had the Runtime clear nothing`;

          return agentEntry(final, playing)?.cut === true
            ? null
            : `${allowed} left it uncut in the Record`;
        });
      }

      const clearedForSpeech = firstFailure(trace.passes, (passRecord, index) =>
        passRecord.pass.report.event === "participant_started_speaking" && passRecord.stopped
          ? `${passName(passRecord, index)}: interruption is not allowed, yet the Runtime cleared the agent when speech started`
          : null,
      );

      if (clearedForSpeech !== null) return clearedForSpeech;

      return firstFailure(overAgent, ({ commitId }) => {
        const leaked = `${commitId}, spoken over Gemini's open turn while live with interruption not allowed`;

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

  /** Invariant 8 · a turn Gemini cuts on its own while live or closing is filed cut. */
  provider_cut_recorded: {
    check: (trace) =>
      firstFailure(trace.observed.cuts, ({ replyId, phase, runtimeFirst }) => {
        if (runtimeFirst || (phase !== "live" && phase !== "closing")) return null;
        const entry = agentEntry(trace.final, replyId);

        if (entry === undefined) return null;

        return entry.cut
          ? null
          : `Gemini cut ${replyId} on its own while ${phase}, yet the Record does not mark it cut`;
      }),
  },
} satisfies Readonly<Record<string, Invariant<GeminiObserved>>>;

type GeminiPairing = Pairing<GeminiAction, GeminiAnswers, GeminiObserved>;

function pairingOf<State, Input, Timer>(
  name: string,
  design: Design<State, Input, Timer>,
  input: DesignInput,
  closing: ClosingPlan,
  interruption: Interruption = "not_allowed",
): GeminiPairing {
  return {
    execution: "Gemini Live",
    design: name,
    run: (history) =>
      record(geminiWorld(design, input, interruption, history.answers), history, closing),
  };
}

/**
 * Every design the catalog runs on Gemini Live: provider-led without a farewell and with one, each
 * with interruption not allowed, and with a farewell, interruption allowed.
 */
export const geminiPairings: readonly GeminiPairing[] = [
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
