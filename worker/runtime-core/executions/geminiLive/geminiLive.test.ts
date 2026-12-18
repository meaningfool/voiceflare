/**
 * Gemini Live end to end through the simulated host, with the fake Gemini driver
 * (`run/geminiLive.testing.ts`): the commands it receives, the Run's phase, its transcript and its
 * final input.
 */
import { describe, expect, it } from "vitest";
import { sampleFarewell, withFarewell } from "../../designs/api/inputSamples.testing.ts";
import { providerLedDesign } from "../../designs/providerLed/design.ts";
import {
  fakeGemini,
  geminiLabel,
  goLiveOnGemini,
  onGeminiLive,
  type GeminiFake,
  type GeminiSimulation,
} from "../../run/geminiLive.testing.ts";
import { geminiLiveResultWarnings } from "../../../providers/geminiLive/usage.ts";
import type { Interruption } from "../contract/interruption.ts";
import { geminiLiveExecution } from "./performer.ts";
import { heardText, type GeminiOutput } from "./state.ts";

/** Provider-led, offering no tools. */
const toolless: typeof providerLedDesign = {
  ...providerLedDesign,
  view: (state, input) => ({ ...providerLedDesign.view(state, input), tools: [] }),
};

function run(interruption: Interruption = "not_allowed", design = providerLedDesign) {
  const sim = onGeminiLive(design, withFarewell, interruption);
  const gemini = fakeGemini(sim, interruption);

  return { sim, gemini };
}

const labels = (sim: GeminiSimulation, from = 0) => sim.commands().slice(from).map(geminiLabel);

/** The opening is asked for, Gemini speaks it for two seconds, and it plays to its end. */
function opening(sim: GeminiSimulation, gemini: GeminiFake) {
  goLiveOnGemini(sim, gemini);
  gemini.startTurn(false);
  gemini.answer();
  gemini.produce("Hello there.");
  gemini.produce("How are you?");
  gemini.finish();
  gemini.answer();
}

/** The tools each output was offered, as the pass checks a call against them. */
const offered = (sim: GeminiSimulation) =>
  sim.run().memory.performer?.playback.outputs.map((output) => [output.outputId, output.offered]);

const agentTurns = (sim: GeminiSimulation) =>
  sim.stored().record.transcript.filter((entry) => entry.role === "agent");

const participantTurns = (sim: GeminiSimulation) =>
  sim.stored().record.transcript.filter((entry) => entry.role === "participant");

describe("Gemini Live", () => {
  it("declares the result warnings Gemini Live's provider names, as the catalog lists them", () => {
    expect(geminiLiveExecution({ interruption: "not_allowed" }).resultWarnings).toEqual([
      ...geminiLiveResultWarnings,
    ]);
  });

  it("sets the session up with the first view's instructions as they are and no tools, opens the participant's audio once live and asks for the opening", () => {
    const { sim, gemini } = run();

    expect(sim.commands()).toEqual([
      { op: "setup", setup: { instructions: "Sample instructions." } },
    ]);
    goLiveOnGemini(sim, gemini);

    expect(sim.stored().lifecycle.phase).toBe("live");
    expect(labels(sim, 1)).toEqual([
      "listen",
      "prompt reply: [Call note, not the participant's words: the participant has just joined the call and has not said anything yet. Start the conversation now, exactly as your instructions say to begin.]",
    ]);
  });

  it("plays the opening as the output asked for, ends it once its turn ends, and files it played at the playhead's end", () => {
    const { sim, gemini } = run();
    opening(sim, gemini);

    expect(labels(sim, 3)).toEqual(["open reply-1 as turn 1", "tools on: finish", "end reply-1"]);
    expect(sim.run().stored.lifecycle.phase).toBe("live");
    expect(agentTurns(sim)).toEqual([
      {
        role: "agent",
        outputId: "reply-1",
        step: "conversation",
        text: "Hello there. How are you?",
        cut: false,
      },
    ]);

    // The opening plays for two seconds, from when its first audio was written.
    sim.advance(2_000);
    expect(sim.passes().at(-1)?.report.event).toBe("output_played");
  });

  it("files the participant's turn in commit order, and plays the reply Gemini starts on its own", () => {
    const { sim, gemini } = run();
    opening(sim, gemini);
    sim.advance(2_000);
    gemini.speak();
    gemini.endSpeech("I am fine.");
    gemini.startTurn(true);
    gemini.answer();

    expect(participantTurns(sim)).toEqual([
      {
        role: "participant",
        commitId: "input-1",
        step: "conversation",
        text: "I am fine.",
        ignored: false,
      },
    ]);
    expect(labels(sim).at(-1)).toBe("open turn-2 as turn 2");
  });

  it("not allowed: speech Gemini reports during its own turn is filed ignored, cuts nothing, and Gemini's reply to it is never heard", () => {
    const { sim, gemini } = run("not_allowed");
    goLiveOnGemini(sim, gemini);
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("A long passage");
    const before = sim.commands().length;
    gemini.speak(true);
    gemini.endSpeech("Wait, sorry.");
    gemini.answer();

    expect(labels(sim, before)).toEqual([]);
    expect(participantTurns(sim)).toEqual([
      expect.objectContaining({ commitId: "input-1", text: "Wait, sorry.", ignored: true }),
    ]);

    gemini.finish();
    gemini.answer();
    sim.advance(1_000);
    gemini.startTurn(true);
    gemini.answer();
    gemini.produce("An answer to the ignored speech.");
    gemini.finish();
    gemini.answer();

    expect(labels(sim)).not.toContain("open turn-2 as turn 2");
    expect(agentTurns(sim).map((entry) => entry.outputId)).toEqual(["reply-1"]);
  });

  it("not allowed: speech over the agent is ignored and leaves the silence limit armed, while speech heard as a turn clears it", () => {
    const sim = onGeminiLive(providerLedDesign, withFarewell, "not_allowed", 20_000);
    const gemini = fakeGemini(sim, "not_allowed");
    const silenceLimit = () =>
      sim.stored().lifecycle.timers.some((timer) => timer.id === "SilenceLimit");
    goLiveOnGemini(sim, gemini);
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("A long passage");
    gemini.speak(true);

    expect(silenceLimit()).toBe(true);

    gemini.endSpeech("Wait, sorry.");
    gemini.answer();
    gemini.finish();
    gemini.answer();
    sim.advance(1_000);

    expect(silenceLimit()).toBe(true);

    gemini.speak();

    expect(silenceLimit()).toBe(false);
  });

  it("allowed: speech over the agent clears the output playing at once and files it cut with the words heard by then", () => {
    const { sim, gemini } = run("allowed");
    goLiveOnGemini(sim, gemini);
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("First sentence here.");
    gemini.produce("Second sentence here.");
    sim.advance(1_000);
    const before = sim.commands().length;
    gemini.speak();
    gemini.answer();

    expect(labels(sim, before)).toEqual(["cancel reply-1", "tools on: finish"]);
    expect(agentTurns(sim)).toEqual([
      {
        role: "agent",
        outputId: "reply-1",
        step: "conversation",
        text: "First sentence here.",
        cut: true,
      },
    ]);
  });

  it("finish: the call is answered at once, the closing removes the tools and stops the audio, and the farewell is asked for once the reply in flight played", () => {
    const { sim, gemini } = run();
    opening(sim, gemini);
    sim.advance(2_000);
    gemini.speak();
    gemini.endSpeech("I am fine.");
    gemini.startTurn(true);
    gemini.answer();
    const before = sim.commands().length;
    gemini.call("finish");

    expect(labels(sim, before)).toEqual(["answer call-1", "stop listening", "tools off"]);
    expect(sim.stored().lifecycle.phase).toBe("closing");

    gemini.answer();
    gemini.produce("Thank you.");
    gemini.finish();
    gemini.answer();
    sim.advance(1_000);

    expect(labels(sim).at(-1)).toBe(
      `prompt farewell: Say exactly this sentence and nothing else: "${sampleFarewell}"`,
    );
    gemini.answer();
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce(sampleFarewell);
    gemini.finish();
    gemini.answer();
    sim.advance(1_000);

    expect(agentTurns(sim).at(-1)).toEqual(
      expect.objectContaining({ step: "closing", text: sampleFarewell, cut: false }),
    );
    expect(sim.stored().lifecycle.end?.reason).toBe("agent_requested_end");
  });

  it("Stop while the participant speaks releases the session at once and names their words pending in the final input", () => {
    const { sim, gemini } = run();
    opening(sim, gemini);
    sim.advance(2_000);
    gemini.speak();
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    gemini.answer();
    sim.advance(5_000);

    expect(sim.stored().lifecycle.end?.reason).toBe("participant_stopped");
    expect(sim.stored().record.finalInput).toEqual({
      outcome: "failed",
      settlement: null,
      timedOut: false,
      commitId: "input-1",
    });
    expect(labels(sim)).toContain("ending release_session");
  });

  it("a session lost while live ends the Run as a provider failure", () => {
    const { sim, gemini } = run();
    opening(sim, gemini);
    gemini.lose();
    gemini.answer();
    sim.advance(15_000);

    expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
  });
});

describe("Gemini Live's tools (#114)", () => {
  it("are given once the opening's turn ended: the opening was offered none, the turns after it the view's", () => {
    const { sim, gemini } = run();
    goLiveOnGemini(sim, gemini);
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("Hello there.");
    expect(labels(sim)).not.toContain("tools on: finish");

    gemini.finish();
    gemini.answer();
    expect(sim.commands().filter((command) => command.op === "tools_on")).toEqual([
      {
        op: "tools_on",
        tools: [{ name: "finish", description: withFarewell.finishToolDescription }],
      },
    ]);

    sim.advance(1_000);
    gemini.speak();
    gemini.endSpeech("I am fine.");
    gemini.startTurn(true);
    gemini.produce("Good.");
    gemini.finish();
    gemini.answer();

    expect(offered(sim)).toEqual([
      ["reply-1", []],
      ["turn-2", ["finish"]],
    ]);
    expect(labels(sim).filter((label) => label === "tools on: finish").length).toBe(1);
  });

  it("not allowed: speech that leaks over the opening does not bring them forward", () => {
    const { sim, gemini } = run("not_allowed");
    goLiveOnGemini(sim, gemini);
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("A long passage");
    gemini.speak(true);
    gemini.endSpeech("Wait, sorry.");
    expect(labels(sim)).not.toContain("tools on: finish");

    gemini.finish();
    expect(labels(sim)).toContain("tools on: finish");
  });

  it("allowed: a participant who interrupts the opening is answered with them, and finish closes the Run", () => {
    const { sim, gemini } = run("allowed");
    goLiveOnGemini(sim, gemini);
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("A long passage");
    gemini.speak();
    gemini.endSpeech("I have to stop.");
    gemini.answer();
    gemini.startTurn(true);
    gemini.answer();
    gemini.call("finish");

    expect(offered(sim)).toEqual([
      ["reply-1", []],
      ["turn-2", ["finish"]],
    ]);
    expect(sim.stored().lifecycle.phase).toBe("closing");
  });

  it.each(["allowed", "not_allowed"] as const)(
    "%s: are given when Gemini cuts its opening on its own",
    (interruption) => {
      const { sim, gemini } = run(interruption);
      goLiveOnGemini(sim, gemini);
      gemini.startTurn(false);
      gemini.answer();
      gemini.produce("A long passage");
      sim.raw({ type: "model.interrupted", turn: 1, at: sim.now() });

      expect(labels(sim).slice(-2)).toEqual(["cancel reply-1", "tools on: finish"]);
    },
  );

  it.each(["allowed", "not_allowed"] as const)(
    "%s: when the participant speaks before the opening starts and Gemini answers them in its place, that answer has them, and its finish closes the Run",
    (interruption) => {
      const { sim, gemini } = run(interruption);
      goLiveOnGemini(sim, gemini);
      gemini.speak();
      expect(labels(sim).at(-1)).toBe("tools on: finish");

      gemini.endSpeech("I have to stop.");
      gemini.answer();
      gemini.startTurn(false);
      gemini.answer();
      gemini.call("finish");

      expect(offered(sim)).toEqual([["reply-1", ["finish"]]]);
      expect(sim.stored().lifecycle.phase).toBe("closing");
    },
  );

  it("are never given when the view has none, and the closing then removes none", () => {
    const { sim, gemini } = run("not_allowed", toolless);
    opening(sim, gemini);
    sim.advance(withFarewell.durationMs);

    expect(sim.stored().lifecycle.phase).toBe("closing");
    expect(
      sim.commands().filter((command) => command.op === "tools_on" || command.op === "tools_off"),
    ).toEqual([]);
    expect(offered(sim)?.[0]).toEqual(["reply-1", []]);
  });

  it("are never given when the closing begins during the opening", () => {
    const { sim, gemini } = run();
    goLiveOnGemini(sim, gemini);
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("A long passage");
    sim.advance(withFarewell.durationMs);
    expect(sim.stored().lifecycle.phase).toBe("closing");

    gemini.finish();
    gemini.answer();
    sim.advance(1_000);
    gemini.answer();
    gemini.startTurn(false);

    expect(labels(sim).at(-1)).toBe("open run:closing as turn 2");
    expect(
      sim.commands().filter((command) => command.op === "tools_on" || command.op === "tools_off"),
    ).toEqual([]);
  });

  it("are never given when Stop ends the Run during the opening", () => {
    const { sim, gemini } = run("allowed");
    goLiveOnGemini(sim, gemini);
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("A long passage");
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    gemini.finish();
    gemini.answer();
    sim.advance(5_000);

    expect(sim.stored().lifecycle.end?.reason).toBe("participant_stopped");
    expect(sim.commands().filter((command) => command.op === "tools_on")).toEqual([]);
  });
});

describe("the words of a cut reply", () => {
  const output = (startsAt: number, playbackEndsAt: number | null): GeminiOutput => ({
    outputId: "reply-1",
    turn: 1,
    step: "conversation",
    offered: [],
    stage: "started",
    generating: playbackEndsAt === null,
    opened: true,
    startsAt,
    audioMs: 3_000,
    playbackEndsAt,
    timed: false,
    deltas: [
      { audioMs: 0, text: "Je vois. " },
      { audioMs: 760, text: "Qu'est-ce qui" },
      { audioMs: 1_760, text: " fait que vous" },
    ],
    requestedBy: null,
  });

  it("spread each delta's words evenly over the audio up to the next one", () => {
    expect(heardText(output(1_000, null), 1_000 + 1_300)).toBe("Je vois. Qu'est-ce");
    expect(heardText(output(1_000, null), 1_000 + 2_100)).toBe("Je vois. Qu'est-ce qui fait");
  });

  it("keep nothing before the audio starts playing, and every word once it all played", () => {
    expect(heardText(output(1_000, null), 900)).toBe("");
    expect(heardText(output(1_000, 4_000), 4_000)).toBe("Je vois. Qu'est-ce qui fait que vous");
  });
});
