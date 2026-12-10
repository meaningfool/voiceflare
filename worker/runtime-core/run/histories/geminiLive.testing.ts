/**
 * Test support: Gemini Live's world for the property-based oracle (`runner.testing.ts`). Its
 * histories feed what the Gemini Live driver delivers, through the fake Gemini driver
 * (`../geminiLive.testing.ts`), and its own invariants judge what only Gemini Live has: tool calls
 * answered before the next prompt, the tools given once the opening is over, interruption enforced over Gemini's own turn handling
 * (Invariant 8), Gemini's own cuts recorded, and an output heard as played only once the page's
 * playhead says it played.
 *
 * The world delivers what Gemini could: a turn's words and audio only while the turn is open, a
 * tool call only from an open turn that started with the session's tools, speech only while the page's audio reaches Gemini, and nothing
 * once the session is lost or the Runtime restarted. Gemini also acts on its own: it starts a
 * reply when it hears a turn end, interrupts its own reply when its session lets speech interrupt,
 * and, as a leak the Runtime must still handle, reports speech during its own turn under
 * `NO_INTERRUPTION`. Every message type the driver delivers is in a coverage table the compiler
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
import { fakeGemini, onGeminiLive, type GeminiSimulation } from "../geminiLive.testing.ts";
import {
  agentEntry,
  defaultClosingCapMs,
  firstFailure,
  histories,
  lifecycle,
  participantEntries,
  participantEntry,
  passName,
  pick,
  record,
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

/** Gemini answers no differently from one history to the next. */
type GeminiAnswers = Readonly<{ steady: true }>;

export const geminiHistories = histories<GeminiAction, GeminiAnswers>({
  actions: weighted,
  answers: Arbitrary.map(
    Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0 }))),
    () => ({ steady: true as const }),
  ),
  describeAnswers: () => "Gemini answers the same way in every history",
});

/**
 * One entry per message type the Gemini Live driver delivers: a type added to `GeminiLiveRaw`
 * fails to compile until the histories feed it or its entry says why they do not
 * (`histories.typecheck.ts`).
 */
export type GeminiCoverage = { readonly [Type in GeminiLiveRaw["type"]]: Coverage };

export const geminiCoverage: GeminiCoverage = {
  "session.ready": { fedBy: "`connect`, and every opening but none" },
  "session.lost": { fedBy: "`failure`, and a history that ends with one" },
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
  "model.turn_complete": { fedBy: "`finish`, and a turn Gemini cut" },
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

/** The Runtime gave Gemini's session its tools, as the world saw it then. */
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
  /** Gemini's turn was open, as the fake says, and the Runtime had not cleared it. */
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
  /** Each output the page played, with when the fake's playhead said its audio ended. */
  playedAudio: readonly Readonly<{ outputId: string; endsAt: number }>[];
  commands: readonly GeminiLiveCommand[];
}>;

function geminiWorld<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  input: DesignInput,
  interruption: Interruption,
): World<GeminiLiveCommand, GeminiAction, GeminiObserved> {
  const simulated = onGeminiLive(design, input, interruption);
  const fed = new Set<string>();
  const given: ToolsGiven[] = [];
  let openingOver = false;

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
        fed.add(message.type);
        openingOver ||= endsOpening(message);
      }

      simulated.raw(...messages);

      while (given.length < timesGiven()) given.push({ phase: phase(), openingOver });
    },
  };

  const gemini = fakeGemini(sim, interruption);
  const calls: CallSeen[] = [];
  const speech: SpeechSeen[] = [];
  const cuts: CutSeen[] = [];
  let commits = 0;
  const phase = () => sim.run().stored.lifecycle.phase;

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
        const over = open !== null && !(open.opened !== null && cleared(open.opened));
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

        // Gemini cut its own turn on hearing it, its session interrupting.
        if (wasOpen && open.interrupted && open.opened !== null)
          cuts.push({
            replyId: open.opened,
            phase: at,
            runtimeFirst: cleared(open.opened, sent),
          });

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

        if (open.opened !== null)
          cuts.push({ replyId: open.opened, phase: at, runtimeFirst: cleared(open.opened, sent) });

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
    fed: () => [...fed],
    observed: () => ({
      calls,
      given,
      speech,
      cuts,
      setting: interruption,
      playedAudio: gemini
        .turns()
        .flatMap((turn) =>
          turn.opened !== null && turn.endsAt !== null && !turn.cancelled
            ? [{ outputId: turn.opened, endsAt: turn.endsAt }]
            : [],
        ),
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

  /**
   * The Lifecycle counts the final output played only once the page's playhead says its audio
   * ended: an output's `PlaybackEnd` timer is the only signal that it played.
   */
  played_at_playhead_end: {
    check: (trace) => {
      const ends = new Map(
        trace.observed.playedAudio.map(({ outputId, endsAt }) => [outputId, endsAt]),
      );

      return firstFailure(trace.passes, (passRecord, index) => {
        const { before, pass } = passRecord;
        const final = pass.stored.lifecycle.finalOutput;
        const earlier = before.lifecycle.finalOutput;

        if (final?.played !== true || earlier?.played === true || final.outputId === null)
          return null;
        const endsAt = ends.get(final.outputId);

        return endsAt === undefined || pass.at >= endsAt
          ? null
          : `${passName(passRecord, index)}: ${final.outputId} counted played before its audio ended at ${String(endsAt)} ms`;
      });
    },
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
    run: (history) => record(geminiWorld(design, input, interruption), history, closing),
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
