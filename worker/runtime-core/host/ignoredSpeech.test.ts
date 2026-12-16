/**
 * The host's record of the participant's speech a Run ignored (`ignoredSpeech.ts`), fed one pass
 * at a time as `hostedRun.ts` feeds it: the Record before the pass and after it.
 *
 * - Runs on Gemini Live, on Realtime and on Cascade through the simulated host, with their real
 *   performers and fake providers (`run/geminiLive.testing.ts`, `run/realtime.testing.ts`,
 *   `run/cascade.testing.ts`): every pass they ran, in their own order. Each execution files an
 *   ignored commit at its own time: Gemini Live and Cascade when they first hear the speech, its
 *   turn's end filing nothing new, and Realtime when the turn ends.
 * - Records filed by hand, for the orders no fake reaches.
 */
import { describe, expect, it } from "vitest";
import { withFarewell } from "../designs/api/inputSamples.testing.ts";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import { createRecord, recordStep, type RecordFact, type RecordState } from "../record/record.ts";
import type { Stored } from "../run/pass.ts";
import { fakeCascade, goLiveOnCascade, onCascade, wordMs } from "../run/cascade.testing.ts";
import { fakeGemini, goLiveOnGemini, onGeminiLive } from "../run/geminiLive.testing.ts";
import { fakeOpenAi, goLive, onRealtime } from "../run/realtime.testing.ts";
import type { SimulatedPass } from "../run/simulation.testing.ts";
import { speechIgnoredBy } from "./ignoredSpeech.ts";

/** A simulated Run as this test reads it: what it stored at its creation, and its passes. */
type Ran = Readonly<{
  writes: () => readonly Stored[];
  passes: () => readonly SimulatedPass<unknown>[];
}>;

/** Each pass of a Run with the Record before it, as the host has it when it records. */
function withRecordBefore(sim: Ran) {
  const [created] = sim.writes();

  if (created === undefined) throw new Error("the Run stored nothing at its creation");
  const passes = sim.passes();

  return passes.map((pass, index) => ({
    pass,
    before: passes[index - 1]?.stored.record ?? created.record,
  }));
}

/** Every record the host makes from the Run's passes, in order, with the event of its pass. */
const recorded = (sim: Ran) =>
  withRecordBefore(sim).flatMap(({ pass, before }) =>
    speechIgnoredBy(before, pass.stored.record).map((ignored) => ({
      event: pass.report.event,
      ...ignored,
    })),
  );

const entryOf = (record: RecordState, commitId: string) =>
  record.transcript.find((entry) => entry.role === "participant" && entry.commitId === commitId);

/** The events of the passes that filed something of one commit in the Record, in order. */
const filingsOf = (sim: Ran, commitId: string) =>
  withRecordBefore(sim).flatMap(({ pass, before }) =>
    entryOf(pass.stored.record, commitId) === entryOf(before, commitId) ? [] : [pass.report.event],
  );

const participantEntries = (sim: Ran) =>
  sim
    .passes()
    .at(-1)
    ?.stored.record.transcript.flatMap((entry) =>
      entry.role === "participant"
        ? [{ commitId: entry.commitId, text: entry.text, ignored: entry.ignored }]
        : [],
    );

describe("the speech a Run on Gemini Live ignored, with Gemini Live's own passes", () => {
  function onGemini(interruption: Interruption) {
    const sim = onGeminiLive(providerLedDesign, withFarewell, interruption);
    const gemini = fakeGemini(sim, interruption);
    goLiveOnGemini(sim, gemini);

    return { sim, gemini };
  }

  it("not allowed: records speech Gemini reports during its own turn once, from the pass that first heard its words, though its turn's end files nothing new and its words come after", () => {
    const { sim, gemini } = onGemini("not_allowed");
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("A long passage");
    gemini.speak(true);
    gemini.endSpeech("Wait, sorry.");
    gemini.answer();

    // Gemini Live's order: the commit is filed ignored as its words are first heard, its turn's
    // end files nothing, and its words fill its place later. A pass of the turn's end that files
    // the commit ignored never comes.
    expect(filingsOf(sim, "input-1")).toEqual([
      "participant_words_heard",
      "participant_text_final",
    ]);
    expect(participantEntries(sim)).toEqual([
      { commitId: "input-1", text: "Wait, sorry.", ignored: true },
    ]);
    expect(recorded(sim)).toEqual([
      { event: "participant_words_heard", commitId: "input-1", step: "conversation" },
    ]);
  });

  it("not allowed: records each ignored commit once, and none of a turn that counted", () => {
    const { sim, gemini } = onGemini("not_allowed");
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("Hello there.");
    gemini.speak(true);
    gemini.endSpeech("Wait, sorry.");
    gemini.finish();
    gemini.answer();
    sim.advance(2_000);
    gemini.speak();
    gemini.endSpeech("I am fine.");
    gemini.startTurn(true);
    gemini.answer();
    gemini.produce("Good to hear.");
    gemini.speak(true);
    gemini.endSpeech("Oh, and also.");
    gemini.finish();
    gemini.answer();
    sim.advance(2_000);

    expect(participantEntries(sim)).toEqual([
      { commitId: "input-1", text: "Wait, sorry.", ignored: true },
      { commitId: "input-2", text: "I am fine.", ignored: false },
      { commitId: "input-3", text: "Oh, and also.", ignored: true },
    ]);
    expect(recorded(sim)).toEqual([
      { event: "participant_words_heard", commitId: "input-1", step: "conversation" },
      { event: "participant_words_heard", commitId: "input-3", step: "conversation" },
    ]);
  });

  it("not allowed: a restart after an ignored commit records it no more", () => {
    const { sim, gemini } = onGemini("not_allowed");
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("A long passage");
    gemini.speak(true);
    gemini.endSpeech("Wait, sorry.");
    gemini.answer();
    const passes = sim.passes().length;
    sim.restart();

    expect(sim.passes().length).toBeGreaterThan(passes);
    expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
    expect(recorded(sim)).toEqual([
      { event: "participant_words_heard", commitId: "input-1", step: "conversation" },
    ]);
  });

  it("allowed: records nothing of speech over the agent, which cuts its reply and counts", () => {
    const { sim, gemini } = onGemini("allowed");
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("First sentence here.");
    sim.advance(1_000);
    gemini.speak();
    gemini.endSpeech("Sorry, one thing.");
    gemini.answer();

    expect(participantEntries(sim)).toEqual([
      { commitId: "input-1", text: "Sorry, one thing.", ignored: false },
    ]);
    expect(recorded(sim)).toEqual([]);
  });
});

describe("the speech a Run on Realtime ignored, with Realtime's own passes", () => {
  it("not allowed: records leaked speech once, from the pass of its turn's end, which files it, and none of the turns that counted", () => {
    const sim = onRealtime(providerLedDesign, withFarewell);
    const openai = fakeOpenAi(sim);
    goLive(sim);
    openai.settle();
    openai.reply(openai.latest(), ["<question>"]);
    const answer = openai.turn("<answer>");
    const reply = openai.latest();
    openai.speak(reply, ["<reply so far>"]);
    const leak = openai.startSpeaking("<leaked words>");
    openai.endTurn(leak, "<leaked words>");
    openai.settle();
    openai.finish(reply);
    openai.play(reply);
    const next = openai.turn("<next answer>");

    // Realtime's order: the commit is filed ignored as its turn ends, and its words fill its place.
    expect(filingsOf(sim, leak)).toEqual(["participant_turn_ended", "participant_text_final"]);
    expect(participantEntries(sim)).toEqual([
      { commitId: answer, text: "<answer>", ignored: false },
      { commitId: leak, text: "<leaked words>", ignored: true },
      { commitId: next, text: "<next answer>", ignored: false },
    ]);
    expect(recorded(sim)).toEqual([
      { event: "participant_turn_ended", commitId: leak, step: "conversation" },
    ]);
  });
});

describe("the speech a Run on Cascade ignored, with Cascade's own passes", () => {
  function onCascadeLive(interruption: Interruption) {
    const sim = onCascade(providerLedDesign, withFarewell, interruption);
    const cascade = fakeCascade(sim);
    goLiveOnCascade(sim, cascade);

    return { sim, cascade };
  }

  /** The cushion, in ms, after the agent's output played before Cascade hears the participant. */
  const gateCushionMs = 180;

  it("not allowed: records speech a closed stream reports over the agent once, from the pass that first heard it, though its turn's end files nothing new and its words come after", () => {
    const { sim, cascade } = onCascadeLive("not_allowed");
    cascade.reply("A long passage of words.");
    cascade.answer();
    cascade.speak("reply-1");
    cascade.answer();
    // Leaked: no recognition stream is open while the opening plays, and a late message reports it.
    cascade.speakUp("Wait, sorry.", true);
    cascade.endTurn("Wait, sorry.");
    cascade.answer();

    // Cascade's order: the commit is filed ignored as its speech is first heard, its turn's end
    // files nothing new, and its words fill its place.
    expect(filingsOf(sim, "input-1")).toEqual([
      "participant_words_heard",
      "participant_text_final",
    ]);
    expect(participantEntries(sim)).toEqual([
      { commitId: "input-1", text: "Wait, sorry.", ignored: true },
    ]);
    expect(recorded(sim)).toEqual([
      { event: "participant_words_heard", commitId: "input-1", step: "conversation" },
    ]);
  });

  it("not allowed: records each ignored commit once, and none of a turn that counted", () => {
    const { sim, cascade } = onCascadeLive("not_allowed");
    cascade.reply("Hello there.");
    cascade.answer();
    cascade.speak("reply-1");
    cascade.answer();
    cascade.speakUp("Wait, sorry.", true);
    cascade.endTurn("Wait, sorry.");
    cascade.answer();
    sim.advance(2 * wordMs + gateCushionMs);
    cascade.answer();
    cascade.speakUp("I am fine.");
    cascade.endTurn("I am fine.");
    cascade.answer();
    cascade.reply("Good to hear.");
    cascade.answer();
    cascade.speak("reply-2");
    cascade.answer();
    cascade.speakUp("Oh, and also.", true);
    cascade.endTurn("Oh, and also.");
    cascade.answer();

    expect(participantEntries(sim)).toEqual([
      { commitId: "input-1", text: "Wait, sorry.", ignored: true },
      { commitId: "input-2", text: "I am fine.", ignored: false },
      { commitId: "input-3", text: "Oh, and also.", ignored: true },
    ]);
    expect(recorded(sim)).toEqual([
      { event: "participant_words_heard", commitId: "input-1", step: "conversation" },
      { event: "participant_words_heard", commitId: "input-3", step: "conversation" },
    ]);
  });

  it("not allowed: a restart after an ignored commit records it no more", () => {
    const { sim, cascade } = onCascadeLive("not_allowed");
    cascade.reply("A long passage of words.");
    cascade.answer();
    cascade.speak("reply-1");
    cascade.answer();
    cascade.speakUp("Wait, sorry.", true);
    cascade.endTurn("Wait, sorry.");
    cascade.answer();
    const passes = sim.passes().length;
    cascade.restarted();
    sim.restart();

    expect(sim.passes().length).toBeGreaterThan(passes);
    expect(sim.stored().lifecycle.end?.reason).toBe("runtime_failed");
    expect(recorded(sim)).toEqual([
      { event: "participant_words_heard", commitId: "input-1", step: "conversation" },
    ]);
  });

  it("allowed: records nothing of speech over the agent, which cuts its reply and counts", () => {
    const { sim, cascade } = onCascadeLive("allowed");
    cascade.reply("First sentence here.");
    cascade.answer();
    cascade.speak("reply-1");
    cascade.answer();
    sim.advance(wordMs);
    cascade.speakUp("Sorry, one thing.");
    cascade.endTurn("Sorry, one thing.");
    cascade.answer();

    expect(participantEntries(sim)).toEqual([
      { commitId: "input-1", text: "Sorry, one thing.", ignored: false },
    ]);
    expect(recorded(sim)).toEqual([]);
  });
});

describe("the speech a Run ignored, in Records filed by hand", () => {
  const filed = (record: RecordState, fact: RecordFact) =>
    recordStep(record, { fact, cut: [], warnings: [], diagnostic: null, ended: null });

  const commit = (commitId: string, step: string, ignored: boolean): RecordFact => ({
    kind: "participant_commit",
    commitId,
    step,
    ignored,
  });

  const words = (commitId: string, step: string, ignored: boolean): RecordFact => ({
    kind: "participant_text",
    commitId,
    step,
    text: "<words>",
    ignored,
  });

  it("records a commit whose words file it ignored before the commit does, from that pass", () => {
    const empty = createRecord();
    const heard = filed(empty, words("input-1", "step-1", true));

    expect(speechIgnoredBy(empty, heard)).toEqual([{ commitId: "input-1", step: "step-1" }]);
    expect(speechIgnoredBy(heard, filed(heard, commit("input-1", "step-1", true)))).toEqual([]);
  });

  it("records a commit filed counted first, then ignored, once it is ignored", () => {
    const counted = filed(createRecord(), commit("input-1", "step-1", false));
    const ignored = filed(counted, words("input-1", "step-1", true));

    expect(speechIgnoredBy(createRecord(), counted)).toEqual([]);
    expect(speechIgnoredBy(counted, ignored)).toEqual([{ commitId: "input-1", step: "step-1" }]);
  });

  it("records nothing more when a later pass files an ignored commit under another step, and records the next ignored commit alone", () => {
    const heard = filed(createRecord(), commit("input-1", "step-1", true));
    const ended = filed(heard, commit("input-1", "step-2", true));
    const next = filed(ended, commit("input-2", "step-2", true));

    expect(entryOf(ended, "input-1")).toEqual(expect.objectContaining({ step: "step-2" }));
    expect(speechIgnoredBy(heard, ended)).toEqual([]);
    expect(speechIgnoredBy(ended, next)).toEqual([{ commitId: "input-2", step: "step-2" }]);
  });

  it("records nothing for a pass that changed no transcript", () => {
    const heard = filed(createRecord(), commit("input-1", "step-1", true));

    expect(speechIgnoredBy(heard, heard)).toEqual([]);
  });
});
