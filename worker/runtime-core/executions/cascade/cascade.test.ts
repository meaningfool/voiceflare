/**
 * Cascade end to end through the simulated host, with the fake Cascade driver
 * (`run/cascade.testing.ts`): the commands it receives, the Run's phase, its transcript, the
 * conversation the model reads and its final input.
 */
import { describe, expect, it } from "vitest";
import { sampleFarewell, withFarewell } from "../../designs/api/inputSamples.testing.ts";
import { providerLedDesign } from "../../designs/providerLed/design.ts";
import {
  cascadeLabel,
  fakeCascade,
  goLiveOnCascade,
  onCascade,
  wordMs,
  type CascadeFake,
  type CascadeSimulation,
} from "../../run/cascade.testing.ts";
import { cascadeResultWarnings } from "../../../providers/cascade/usage.ts";
import type { Interruption } from "../contract/interruption.ts";
import { cascadeExecution } from "./performer.ts";
import { heardText, type CascadeOutput } from "./state.ts";

/** The cushion, in ms, after the agent's output played before the gate opens again: 150 to 200 ms. */
const gateCushionMs = 180;

function run(interruption: Interruption = "not_allowed") {
  const sim = onCascade(providerLedDesign, withFarewell, interruption);
  const cascade = fakeCascade(sim);

  return { sim, cascade };
}

const labels = (sim: CascadeSimulation, from = 0) => sim.commands().slice(from).map(cascadeLabel);

const agentTurns = (sim: CascadeSimulation) =>
  sim.stored().record.transcript.filter((entry) => entry.role === "agent");

const participantTurns = (sim: CascadeSimulation) =>
  sim.stored().record.transcript.filter((entry) => entry.role === "participant");

/** The tools each output's request offered, as the pass checks a call against them. */
const offered = (sim: CascadeSimulation) =>
  sim.run().memory.performer?.playback.outputs.map((output) => [output.outputId, output.offered]);

/** The tools of each reply's request, by name, in order. */
const requestedTools = (cascade: CascadeFake) =>
  cascade.requests().map((request) => request.tools.map(({ name }) => name));

/** The opening, asked for once live, answered and spoken; it then plays to its end. */
function opening(
  sim: CascadeSimulation,
  cascade: CascadeFake,
  words = "Hello there, how are you?",
) {
  goLiveOnCascade(sim, cascade);
  cascade.reply(words);
  cascade.answer();
  cascade.speak("reply-1");
  cascade.answer();
}

describe("Cascade", () => {
  it("declares the result warnings Cascade's providers name, as the catalog lists them", () => {
    expect(cascadeExecution({ interruption: "not_allowed" }).resultWarnings).toEqual([
      ...cascadeResultWarnings,
    ]);
  });

  it("asks the model for the opening once live, with the instructions as they are, no conversation yet and no tools, so it cannot end the call before the participant spoke", () => {
    const { sim, cascade } = run();

    expect(sim.commands()).toEqual([]);
    goLiveOnCascade(sim, cascade);

    expect(sim.stored().lifecycle.phase).toBe("live");
    expect(labels(sim)).toEqual(["respond reply-1"]);
    expect(cascade.requests()).toEqual([
      { instructions: "Sample instructions.", history: [], tools: [] },
    ]);
    expect(offered(sim)).toEqual([["reply-1", []]]);
  });

  it("not allowed: keeps the recognition stream closed while the opening plays, and opens a fresh one a cushion after it played", () => {
    const { sim, cascade } = run();
    opening(sim, cascade);
    const endsAt = 5 * wordMs;

    expect(labels(sim)).toEqual(["respond reply-1", "end reply-1"]);
    sim.advance(endsAt);
    cascade.answer();
    expect(agentTurns(sim)).toEqual([
      {
        role: "agent",
        outputId: "reply-1",
        step: "conversation",
        text: "Hello there, how are you?",
        cut: false,
      },
    ]);
    expect(cascade.listening()).toBe(false);

    sim.advance(gateCushionMs - 1);
    cascade.answer();
    expect(cascade.listening()).toBe(false);
    sim.advance(1);
    cascade.answer();
    expect(cascade.listening()).toBe(true);
    expect(labels(sim, 2)).toEqual(["listen"]);
  });

  it("not allowed: answers a turn with the conversation so far and closes the stream while the reply is on its way", () => {
    const { sim, cascade } = run();
    opening(sim, cascade);
    sim.advance(5 * wordMs + gateCushionMs);
    cascade.answer();
    cascade.speakUp("Fine, thanks.");
    cascade.endTurn("Fine, thanks.");
    cascade.answer();

    expect(labels(sim, 3)).toEqual(["respond reply-2", "deafen"]);
    expect(cascade.requests()[1]).toEqual({
      instructions: "Sample instructions.",
      history: [
        { role: "agent", text: "Hello there, how are you?" },
        { role: "participant", text: "Fine, thanks." },
      ],
      tools: [{ name: "finish", description: "Sample finish description." }],
    });
    expect(offered(sim)).toEqual([
      ["reply-1", []],
      ["reply-2", ["finish"]],
    ]);
    expect(participantTurns(sim)).toEqual([
      {
        role: "participant",
        commitId: "input-1",
        step: "conversation",
        text: "Fine, thanks.",
        ignored: false,
      },
    ]);
  });

  it("not allowed: ignores speech a late stream reports over the agent, and nothing answers it", () => {
    const { sim, cascade } = run();
    goLiveOnCascade(sim, cascade);
    // A recognition stream that was open as the opening started reports speech over it.
    sim.raw({ type: "input.started" }, { type: "input.ended", text: "Leaked words." });
    cascade.answer();

    expect(participantTurns(sim)).toEqual([
      {
        role: "participant",
        commitId: "input-1",
        step: "conversation",
        text: "Leaked words.",
        ignored: true,
      },
    ]);
    expect(labels(sim)).toEqual(["respond reply-1"]);
  });

  it("not allowed: speech a late stream reports over the agent is ignored and leaves the silence limit armed", () => {
    const sim = onCascade(providerLedDesign, withFarewell, "not_allowed", 20_000);
    const cascade = fakeCascade(sim);
    const silenceLimit = () =>
      sim.stored().lifecycle.timers.some((timer) => timer.id === "SilenceLimit");
    goLiveOnCascade(sim, cascade);
    sim.raw({ type: "input.started" });

    expect(silenceLimit()).toBe(true);

    sim.raw({ type: "input.started" }, { type: "input.ended", text: "Leaked words." });
    cascade.answer();

    expect(silenceLimit()).toBe(true);
  });

  it("allowed: speech over the agent counts and clears the silence limit", () => {
    const sim = onCascade(providerLedDesign, withFarewell, "allowed", 20_000);
    const cascade = fakeCascade(sim);
    goLiveOnCascade(sim, cascade);
    sim.raw({ type: "input.started" });

    expect(sim.stored().lifecycle.timers.some((timer) => timer.id === "SilenceLimit")).toBe(false);
  });

  it("not allowed: a turn over the agent whose end never came is over once a fresh stream opens, so the next answer is a turn of its own and gets its reply", () => {
    const { sim, cascade } = run();
    opening(sim, cascade);
    // A closed recognition stream reports speech late, and never ends its turn.
    cascade.speakUp("Leaked", true);
    sim.advance(5 * wordMs + gateCushionMs);
    cascade.answer();
    cascade.speakUp("Fine, thanks.");
    cascade.endTurn("Fine, thanks.");
    cascade.answer();

    expect(
      participantTurns(sim).map(({ commitId, text, ignored }) => [commitId, text, ignored]),
    ).toEqual([
      ["input-1", "", true],
      ["input-2", "Fine, thanks.", false],
    ]);
    expect(cascade.requests()[1]?.history).toEqual([
      { role: "agent", text: "Hello there, how are you?" },
      { role: "participant", text: "Fine, thanks." },
    ]);
  });

  it("allowed: hears the participant from going live, cuts the opening at once on speech over it, keeping the words heard by its timestamps", () => {
    const { sim, cascade } = run("allowed");
    goLiveOnCascade(sim, cascade);
    expect(labels(sim)).toEqual(["respond reply-1", "listen"]);
    cascade.reply("One two three four five six.");
    cascade.answer();
    cascade.speak("reply-1");
    cascade.answer();
    // Three words have played and the fourth has not reached its middle.
    sim.advance(3 * wordMs + wordMs / 2 - 1);
    cascade.speakUp("Wait.");
    cascade.answer();

    expect(agentTurns(sim)).toEqual([
      {
        role: "agent",
        outputId: "reply-1",
        step: "conversation",
        text: "One two three",
        cut: true,
      },
    ]);
    expect(labels(sim, 2)).toEqual(["end reply-1", "cancel reply-1"]);

    cascade.endTurn("Wait.");
    cascade.answer();
    // A fresh stream hears the next turn, and the model reads what was heard.
    expect(labels(sim, 4)).toEqual(["listen", "respond reply-2"]);
    expect(cascade.requests()[1]?.history).toEqual([
      { role: "agent", text: "One two three" },
      { role: "participant", text: "Wait." },
    ]);
    expect(cascade.streams()).toBe(2);
  });

  it("allowed: cuts a reply the page never heard from without recording it", () => {
    const { sim, cascade } = run("allowed");
    goLiveOnCascade(sim, cascade);
    cascade.speakUp();
    cascade.answer();

    expect(labels(sim)).toEqual(["respond reply-1", "listen", "cancel reply-1"]);
    expect(agentTurns(sim)).toEqual([]);
  });

  it("finishes: the reply that calls finish plays to its end, then the farewell is said word for word under closing, and the Run ends gracefully", () => {
    const { sim, cascade } = run();
    opening(sim, cascade);
    sim.advance(5 * wordMs + gateCushionMs);
    cascade.answer();
    cascade.speakUp("That is all.");
    cascade.endTurn("That is all.");
    cascade.answer();
    cascade.reply("Great, thank you.", "finish");
    cascade.answer();
    expect(sim.stored().lifecycle.phase).toBe("closing");
    cascade.speak("reply-2");
    cascade.answer();
    sim.advance(3 * wordMs);
    cascade.answer();

    const farewell = cascade.outputs().find((output) => output.kind === "farewell");
    expect(farewell?.text).toBe(sampleFarewell);
    // The farewell is said with no model, and offered no tools.
    expect(offered(sim)).toEqual([
      ["reply-1", []],
      ["reply-2", ["finish"]],
      [farewell?.outputId, []],
    ]);
    cascade.speak(farewell?.outputId ?? "");
    cascade.answer();
    sim.advance(60_000);
    cascade.answer();

    expect(agentTurns(sim).map(({ step, text, cut }) => [step, text, cut])).toEqual([
      ["conversation", "Hello there, how are you?", false],
      ["conversation", "Great, thank you.", false],
      ["closing", sampleFarewell, false],
    ]);
    expect(sim.stored().lifecycle.end?.reason).toBe("agent_requested_end");
    expect(labels(sim)).toContain("ending release_session");
  });

  it("Stop mid-answer: stops the page's audio reaching the stream, finalizes it and keeps the words said so far as the last answer", () => {
    const { sim, cascade } = run("allowed");
    opening(sim, cascade);
    sim.advance(10_000);
    cascade.answer();
    cascade.speakUp("I was saying that");
    cascade.answer();
    const before = sim.commands().length;
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    // The release waits for the finalization: closing the stream would lose it.
    expect(labels(sim, before)).toEqual([
      "hold",
      "ending settle_last_answer",
      "ending discard_later_input",
    ]);
    cascade.answer();
    expect(labels(sim, before).at(-1)).toBe("ending release_session");
    sim.advance(60_000);
    cascade.answer();

    expect(labels(sim, before)[0]).toBe("hold");
    expect(participantTurns(sim)).toEqual([
      {
        role: "participant",
        commitId: "input-1",
        step: "conversation",
        text: "I was saying that",
        ignored: false,
      },
    ]);
    expect(sim.stored().record.finalInput).toEqual({
      outcome: "done",
      settlement: "settled",
      timedOut: false,
      commitId: "input-1",
    });
    expect(sim.stored().lifecycle.end?.reason).toBe("participant_stopped");
  });

  it("Stop mid-answer: releases the streams once the finalization's wait ran out, the last answer failed as timed out", () => {
    const { sim, cascade } = run("allowed");
    opening(sim, cascade);
    sim.advance(10_000);
    cascade.answer();
    cascade.speakUp("I was saying that");
    cascade.answer();
    const before = sim.commands().length;
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    // Soniox does not answer the finalization.
    sim.advance(4_999);
    expect(labels(sim, before)).not.toContain("ending release_session");
    sim.advance(1);
    expect(labels(sim, before).at(-1)).toBe("ending release_session");
    // The finalization the stream answers on its release comes too late to count.
    cascade.answer();
    sim.advance(60_000);
    cascade.answer();

    // The commit stays, its words never came.
    expect(participantTurns(sim).map((turn) => turn.text)).toEqual([""]);
    expect(sim.stored().record.finalInput).toMatchObject({
      outcome: "failed",
      timedOut: true,
      commitId: "input-1",
    });
    expect(sim.stored().lifecycle.end?.reason).toBe("participant_stopped");
  });

  it("fails the Run when a reply asked for does not start in time", () => {
    const { sim, cascade } = run();
    goLiveOnCascade(sim, cascade);
    sim.advance(15_000);
    cascade.answer();

    expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
  });
});

describe("Cascade's tools", () => {
  it("refuses a finish the model would call on the opening, which offered none: the call is filed not offered and the Run stays live", () => {
    const { sim, cascade } = run();
    goLiveOnCascade(sim, cascade);
    // A model can only call a tool it was offered, so the fake never does: the driver's messages
    // are fed as they would come.
    sim.raw(
      { type: "reply.started", outputId: "reply-1" },
      { type: "reply.tool_call", outputId: "reply-1", callId: "call-1", name: "finish" },
    );
    cascade.answer();

    expect(sim.stored().record.toolCalls).toEqual([
      {
        callId: "call-1",
        name: "finish",
        outputId: "reply-1",
        step: "conversation",
        disposition: "not_offered",
      },
    ]);
    expect(sim.stored().lifecycle.phase).toBe("live");
  });

  it("allowed: a reply that takes the place of an opening cut as the participant spoke over it is offered the tools, and its finish closes the Run", () => {
    const { sim, cascade } = run("allowed");
    goLiveOnCascade(sim, cascade);
    cascade.reply("One two three four five six.");
    cascade.answer();
    cascade.speak("reply-1");
    cascade.answer();
    sim.advance(2 * wordMs);
    cascade.speakUp("Sorry, I have to go.");
    cascade.answer();
    cascade.endTurn("Sorry, I have to go.");
    cascade.answer();

    expect(agentTurns(sim).map(({ outputId, cut }) => [outputId, cut])).toEqual([
      ["reply-1", true],
    ]);
    expect(requestedTools(cascade)).toEqual([[], ["finish"]]);
    expect(cascade.requests()[1]?.history).toEqual([
      { role: "agent", text: "One two" },
      { role: "participant", text: "Sorry, I have to go." },
    ]);
    cascade.reply("Goodbye then.", "finish");
    cascade.answer();

    expect(offered(sim)).toEqual([
      ["reply-1", []],
      ["reply-2", ["finish"]],
    ]);
    expect(sim.stored().record.toolCalls.map(({ disposition }) => disposition)).toEqual([
      "to_design",
    ]);
    expect(sim.stored().lifecycle.phase).toBe("closing");
  });

  it("allowed: a reply that takes the place of an opening dropped before the model answered it, once the participant spoke, is offered the tools", () => {
    const { sim, cascade } = run("allowed");
    goLiveOnCascade(sim, cascade);
    cascade.speakUp("Hello?");
    cascade.answer();
    cascade.endTurn("Hello?");
    cascade.answer();

    expect(labels(sim)).toEqual([
      "respond reply-1",
      "listen",
      "cancel reply-1",
      "listen",
      "respond reply-2",
    ]);
    expect(agentTurns(sim)).toEqual([]);
    expect(cascade.requests()[1]).toEqual({
      instructions: "Sample instructions.",
      history: [{ role: "participant", text: "Hello?" }],
      tools: [{ name: "finish", description: "Sample finish description." }],
    });
    expect(offered(sim)).toEqual([
      ["reply-1", []],
      ["reply-2", ["finish"]],
    ]);
  });

  it("allowed: a turn the recognition gave no words for leaves the model nothing of the participant's to read, so the reply after it is offered none, and the reply after their first words is offered the tools", () => {
    const { sim, cascade } = run("allowed");
    opening(sim, cascade);
    sim.advance(5 * wordMs);
    cascade.answer();
    cascade.speakUp("");
    cascade.endTurn("");
    cascade.answer();
    cascade.reply("Are you still there?");
    cascade.answer();
    cascade.speak("reply-2");
    cascade.answer();
    sim.advance(4 * wordMs);
    cascade.answer();
    cascade.speakUp("Yes.");
    cascade.endTurn("Yes.");
    cascade.answer();

    expect(requestedTools(cascade)).toEqual([[], [], ["finish"]]);
    expect(cascade.requests()[1]?.history).toEqual([
      { role: "agent", text: "Hello there, how are you?" },
    ]);
    expect(offered(sim)).toEqual([
      ["reply-1", []],
      ["reply-2", []],
      ["reply-3", ["finish"]],
    ]);
  });
});

describe("the words of a cut output heard", () => {
  const output = (words: CascadeOutput["words"], text: string | null = "a b"): CascadeOutput => ({
    outputId: "reply-1",
    step: "conversation",
    offered: [],
    stage: "started",
    kind: "reply",
    text,
    startsAt: 1_000,
    words,
    spoken: false,
    playbackEndsAt: null,
    timed: false,
    requestedBy: "reply-1",
  });

  it("counts each word once its middle played, by the playhead", () => {
    const spoken = output([
      { text: "Hello", startMs: 0, endMs: 400 },
      { text: "there.", startMs: 400, endMs: 800 },
    ]);

    expect(heardText(spoken, 1_199)).toBe("");
    expect(heardText(spoken, 1_200)).toBe("Hello");
    expect(heardText(spoken, 1_600)).toBe("Hello there.");
  });

  it("keeps the whole text when the speech gave no timestamps, and nothing before its audio started", () => {
    expect(heardText(output([]), 1_000)).toBe("a b");
    expect(heardText({ ...output([]), startsAt: null }, 5_000)).toBe("");
  });
});

describe("Cascade's failures", () => {
  it("ends the Run as a provider failure when a provider's operation is lost while live", () => {
    const { sim, cascade } = run();
    opening(sim, cascade);
    cascade.lose();
    cascade.answer();
    sim.advance(15_000);
    cascade.answer();

    expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
  });

  it("keeps the turn a lost recognition stream left open: the final input names the answer whose words never came", () => {
    const { sim, cascade } = run();
    opening(sim, cascade);
    sim.advance(5 * wordMs + gateCushionMs);
    cascade.answer();
    cascade.speakUp("I was saying");
    sim.raw({ type: "provider.lost", part: "speech_input", code: "soniox_closed_1011" });
    // The driver dropped the stream as it was lost: nothing is left to finalize.
    sim.raw({
      type: "input.finalized",
      directiveId: "ending:settle_last_answer#1",
      text: null,
    });

    expect(sim.stored().record.finalInput).toMatchObject({
      outcome: "failed",
      commitId: "input-1",
    });
  });

  it("keeps the turn the closing's stream left open: the final input names the answer the time limit interrupted", () => {
    const { sim, cascade } = run();
    opening(sim, cascade);
    sim.advance(5 * wordMs + gateCushionMs);
    cascade.answer();
    cascade.speakUp("I was saying");
    sim.advance(withFarewell.durationMs);
    cascade.answer();
    expect(sim.stored().lifecycle.phase).toBe("closing");
    expect(cascade.listening()).toBe(false);
    sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    cascade.answer();

    expect(sim.stored().record.finalInput).toMatchObject({
      outcome: "failed",
      commitId: "input-1",
    });
  });

  it("after a restart, names the speech the handle says was heard pending in the final input", () => {
    const { sim, cascade } = run("allowed");
    opening(sim, cascade);
    sim.advance(10_000);
    cascade.answer();
    cascade.speakUp();
    cascade.restarted();
    sim.restart();
    cascade.answer();
    sim.advance(15_000);
    cascade.answer();

    expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
    expect(sim.stored().record.finalInput).toEqual({
      outcome: "failed",
      settlement: null,
      timedOut: false,
      commitId: "input-1",
    });
  });
});
