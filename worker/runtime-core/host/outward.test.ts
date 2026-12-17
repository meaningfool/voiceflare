import { describe, expect, it } from "vitest";
import { withFarewell, withoutFarewell } from "../designs/api/inputSamples.testing.ts";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import {
  fakeOpenAi,
  goLive,
  onRealtime,
  type RealtimeSimulation,
} from "../run/realtime.testing.ts";
import { endingPayload, failedEndingPayload, hasBegunEnding } from "./outward.ts";

/**
 * Whether the Run has begun to end, and the `runtime.ending` the host publishes then from the
 * Lifecycle it stores, as `hostedRun.ts` builds it after the pass.
 */
function endingOf(sim: RealtimeSimulation, stopSource: string | null = null) {
  const { lifecycle } = sim.stored();

  return {
    begun: hasBegunEnding(lifecycle),
    payload: endingPayload(lifecycle, sim.now(), stopSource),
  };
}

/** A live Run on Realtime whose opening played; `farewell` says whether its input sets one. */
function liveRun(farewell: boolean) {
  const sim = onRealtime(providerLedDesign, farewell ? withFarewell : withoutFarewell);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  openai.turn("<answer 1>");
  openai.settle();

  return { sim, openai };
}

describe("runtime.ending's strategy: how the page's media ends", () => {
  it.each([
    ["with a farewell", true],
    ["without a farewell", false],
  ])(
    "names the agent's graceful completion once the closing's final output played, %s",
    (_, farewell) => {
      const { sim, openai } = liveRun(farewell);
      const reply = openai.latest();
      openai.reply(reply, ["<thanks>"]);
      openai.call(reply, "finish");
      openai.settle();

      if (openai.latest() !== reply) openai.reply(openai.latest(), ["Thank you. Goodbye."]);
      openai.settle();
      expect(sim.stored().lifecycle.finalOutput?.played).toBe(true);
      // The margin after the final output's playback ends the closing.
      sim.advance(2_000);
      openai.settle();

      expect(endingOf(sim)).toMatchObject({
        begun: true,
        payload: {
          endReason: "agent_requested_end",
          source: "agent_completion",
          strategy: "graceful_agent_completion",
        },
      });
    },
  );

  it("names a hard stop for a closing that ends before its farewell played", () => {
    const { sim, openai } = liveRun(true);
    const reply = openai.latest();
    openai.reply(reply, ["<thanks>"]);
    openai.call(reply, "finish");
    openai.settle();
    // The farewell speaks; the participant stops before it finished playing.
    openai.speak(openai.latest(), ["Thank you."]);
    expect(sim.stored().lifecycle.finalOutput?.played).toBe(false);
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });

    expect(endingOf(sim, "browser_request")).toMatchObject({
      begun: true,
      payload: {
        endReason: "agent_requested_end",
        strategy: "hard_stop",
      },
    });
  });

  it.each(["participant_stopped", "participant_disconnected", "runtime_failed"] as const)(
    "names a hard stop for a live Run a Stop ends as %s",
    (cause) => {
      const { sim } = liveRun(false);
      sim.send({ source: "browser", kind: "stop", cause });

      expect(endingOf(sim, "browser_request")).toMatchObject({
        begun: true,
        payload: {
          endReason: cause,
          strategy: "hard_stop",
        },
      });
    },
  );

  it("names the agent's graceful completion for a time limit whose last reply played to its end", () => {
    const { sim, openai } = liveRun(false);
    const reply = openai.latest();
    sim.advance(60_000 - sim.now());
    openai.settle();
    // The closing lets the reply in progress finish; it plays, then the margin ends the Run.
    openai.reply(reply, ["<question 2>"]);
    openai.settle();
    sim.advance(2_000);
    openai.settle();

    expect(endingOf(sim)).toMatchObject({
      begun: true,
      payload: {
        endReason: "timebox_reached",
        source: "timebox_alarm",
        strategy: "graceful_agent_completion",
      },
    });
  });

  it("names a hard stop for a Run whose stored state no longer decodes", () => {
    expect(failedEndingPayload(1_000)).toEqual({
      endReason: "runtime_failed",
      source: "runtime_restart",
      strategy: "hard_stop",
      finalizationCutoffAt: 1_000,
      drainDeadline: 1_000,
    });
  });
});

describe("runtime.ending for a Run its silence limit ends", () => {
  it("names participant_silent, from the silence timeout, with a hard stop", () => {
    const sim = onRealtime(providerLedDesign, withoutFarewell, "not_allowed", 20_000);
    const openai = fakeOpenAi(sim);
    goLive(sim);
    openai.settle();
    sim.advance(20_000);

    expect(endingOf(sim)).toMatchObject({
      begun: true,
      payload: {
        endReason: "participant_silent",
        source: "silence_timeout",
        strategy: "hard_stop",
      },
    });
  });
});
