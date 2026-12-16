/**
 * The conversation's transitions the host records (`conversationTransition.ts`), derived from the
 * Lifecycle's state before each pass and after it, as `hostedRun.ts` derives them.
 *
 * - Runs on Realtime, on Gemini Live and on Cascade through the simulated host, with their real
 *   performers and fake providers (`run/realtime.testing.ts`, `run/geminiLive.testing.ts`,
 *   `run/cascade.testing.ts`), every pass in their own order. Each execution ends a Run on events
 *   of its own, yet records the same transitions for the same ending, whatever ended it.
 * - Lifecycle states made by hand, for the positions no Run on these designs reaches: another
 *   step.
 */
import { describe, expect, it } from "vitest";
import { withFarewell } from "../designs/api/inputSamples.testing.ts";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import type { LifecycleState } from "../lifecycle/lifecycle.ts";
import { fakeCascade, goLiveOnCascade, onCascade } from "../run/cascade.testing.ts";
import { fakeGemini, goLiveOnGemini, onGeminiLive } from "../run/geminiLive.testing.ts";
import type { Stored } from "../run/pass.ts";
import { fakeOpenAi, feed, goLive, onRealtime, recorded } from "../run/realtime.testing.ts";
import type { SimulatedPass } from "../run/simulation.testing.ts";
import { conversationTransition } from "./conversationTransition.ts";

/** A simulated Run as this test drives it, whatever its execution. */
type Ran = Readonly<{
  writes: () => readonly Stored[];
  passes: () => readonly SimulatedPass<unknown>[];
  stored: () => Stored;
  advance: (ms: number) => void;
  stop: () => void;
  /** The provider answers what it was sent. */
  answer: () => void;
  /** The provider's connection is lost without the Run asking. */
  lose: () => void;
  /** The Runtime restarts: the provider's session is lost with it. */
  restart: () => void;
}>;

/** The design's step label while live: provider-led has one step. */
const step = "conversation";

/** Every transition the host records from the Run's passes, in order. */
function transitions(ran: Ran) {
  const [created] = ran.writes();

  if (created === undefined) throw new Error("the Run stored nothing at its creation");
  const passes = ran.passes();

  return passes.flatMap((pass, index) => {
    const before = passes[index - 1]?.stored ?? created;
    // The host's memory holds the design's step, but for a restart's pass, which starts from none.
    const stepBefore = pass.report.event === "restart" ? null : step;
    const moved = conversationTransition(before.lifecycle, stepBefore, pass.stored.lifecycle, step);

    return moved === null ? [] : [moved];
  });
}

/** A live Run on each execution, with provider-led and its farewell, its opening played. */
const executions: readonly (readonly [string, () => Ran])[] = [
  [
    "Realtime",
    () => {
      const sim = onRealtime(providerLedDesign, withFarewell);
      const openai = fakeOpenAi(sim);
      goLive(sim);
      openai.settle();
      openai.reply(openai.latest(), ["<opening>"]);
      openai.settle();

      return {
        ...sim,
        stop: () => sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" }),
        answer: () => openai.settle(),
        lose: () => feed(sim, recorded.sessionClosed()),
        restart: () => {
          openai.forget();
          sim.restart();
        },
      };
    },
  ],
  [
    "Gemini Live",
    () => {
      const sim = onGeminiLive(providerLedDesign, withFarewell);
      const gemini = fakeGemini(sim, "not_allowed");
      goLiveOnGemini(sim, gemini);
      gemini.startTurn(false);
      gemini.answer();
      gemini.produce("<opening>");
      gemini.finish();
      gemini.answer();

      return {
        ...sim,
        stop: () => sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" }),
        answer: () => gemini.answer(),
        lose: () => gemini.lose(),
        restart: () => {
          gemini.forget();
          sim.restart();
        },
      };
    },
  ],
  [
    "Cascade",
    () => {
      const sim = onCascade(providerLedDesign, withFarewell);
      const cascade = fakeCascade(sim);
      goLiveOnCascade(sim, cascade);
      cascade.reply("<opening>");
      cascade.answer();
      cascade.speak("reply-1");
      cascade.answer();

      return {
        ...sim,
        stop: () => sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" }),
        answer: () => cascade.answer(),
        lose: () => cascade.lose(),
        restart: () => {
          cascade.restarted();
          sim.restart();
        },
      };
    },
  ],
];

/** The sample's time limit: past it, the Run closes with its farewell. */
const timeLimitMs = withFarewell.durationMs;

/** The closing's default cap: past it, the closing ends whether or not its farewell played. */
const closingCapMs = 45_000;

const live = { phase: "live", step } as const;
const closing = { phase: "closing", farewell: true } as const;
const ending = { phase: "ending" } as const;

/** The phases a Run has once it began to end. */
const afterClosing = ["ending", "ended", "delivered"];

/** Moves the Run into its closing at its time limit. */
function closeAtTimeLimit(ran: Ran) {
  ran.advance(timeLimitMs);
  ran.answer();
}

describe.each(executions)("the conversation's transitions on %s", (_, start) => {
  it("records the participant's Stop while live as the move from live to the ending", () => {
    const ran = start();
    ran.stop();

    expect(ran.stored().lifecycle.end?.reason).toBe("participant_stopped");
    expect(transitions(ran)).toEqual([{ from: live, to: ending }]);
  });

  it("records a connection lost while live as the move from live to the ending", () => {
    const ran = start();
    ran.lose();

    expect(ran.stored().lifecycle.end?.reason).toBe("runtime_failed");
    expect(transitions(ran)).toEqual([{ from: live, to: ending }]);
  });

  it("records the time limit's closing, then the participant's Stop in it as the move to the ending", () => {
    const ran = start();
    closeAtTimeLimit(ran);
    ran.stop();

    expect(transitions(ran)).toEqual([
      { from: live, to: closing },
      { from: closing, to: ending },
    ]);
  });

  it("records a closing that runs past its cap as the move to the ending", () => {
    const ran = start();
    closeAtTimeLimit(ran);
    ran.advance(closingCapMs);

    expect(ran.stored().lifecycle.end?.reason).toBe("timebox_reached");
    expect(transitions(ran)).toEqual([
      { from: live, to: closing },
      { from: closing, to: ending },
    ]);
  });

  it("records a connection lost in the closing as the move to the ending", () => {
    const ran = start();
    closeAtTimeLimit(ran);
    ran.lose();

    expect(afterClosing).toContain(ran.stored().lifecycle.phase);
    expect(transitions(ran)).toEqual([
      { from: live, to: closing },
      { from: closing, to: ending },
    ]);
  });

  it("records a restart in the closing as the move to the ending", () => {
    const ran = start();
    closeAtTimeLimit(ran);
    ran.restart();

    expect(ran.passes().at(-1)?.report.event).toBe("restart");
    expect(transitions(ran)).toEqual([
      { from: live, to: closing },
      { from: closing, to: ending },
    ]);
  });

  it("records nothing for a restart while live, whose step the Run's memory lost", () => {
    const ran = start();
    ran.restart();

    expect(ran.stored().lifecycle.end?.reason).toBe("runtime_failed");
    expect(transitions(ran)).toEqual([]);
  });
});

describe("the conversation's transitions, from Lifecycle states made by hand", () => {
  /** A live Run's Lifecycle state, from a Run on Realtime. */
  function liveLifecycle(): LifecycleState {
    const start = executions[0]?.[1];

    if (start === undefined) throw new Error("no execution to run on");

    return start().stored().lifecycle;
  }

  it("records a move to another step while live, and nothing for a pass that stays on its step", () => {
    const atLive = liveLifecycle();

    expect(conversationTransition(atLive, "first", atLive, "second")).toEqual({
      from: { phase: "live", step: "first" },
      to: { phase: "live", step: "second" },
    });
    expect(conversationTransition(atLive, "first", atLive, "first")).toBeNull();
  });

  it("records nothing from a Run that was not yet live", () => {
    const atLive = liveLifecycle();

    expect(conversationTransition({ ...atLive, phase: "starting" }, null, atLive, step)).toBeNull();
  });
});
