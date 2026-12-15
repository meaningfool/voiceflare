/**
 * The Run's turn timing (`turnTiming.ts`), fed one pass at a time as the host feeds it.
 *
 * - Runs on Gemini Live and on Realtime through the simulated host, with their real performers and
 *   fake providers (`run/geminiLive.testing.ts`, `run/realtime.testing.ts`): every pass they ran,
 *   in their own order, goes to a timer with their own first-audio match. Each execution files a
 *   participant's commit at its own time: Gemini Live when it first hears their words, Realtime
 *   when their turn ends.
 * - Passes made by hand, in either order, for the rules no fake reaches as easily.
 *
 * The Realtime Runs through the host (`host.platform.test.ts`) show the same rules end to end.
 */
import { describe, expect, it } from "vitest";
import { withFarewell } from "../designs/api/inputSamples.testing.ts";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import type { GeminiLiveRaw } from "../executions/geminiLive/messages.ts";
import type { RealtimeRaw } from "../executions/realtime/messages.ts";
import type { Phase } from "../lifecycle/phases.ts";
import type { RecordFact } from "../record/record.ts";
import type { RouteKey } from "../run/events.ts";
import { fakeGemini, goLiveOnGemini, onGeminiLive } from "../run/geminiLive.testing.ts";
import { fakeOpenAi, goLive, onRealtime } from "../run/realtime.testing.ts";
import type { SimulatedPass } from "../run/simulation.testing.ts";
import { geminiLiveFirstAudio } from "./executions/geminiLiveFirstAudio.ts";
import { realtimeFirstAudio } from "./executions/realtimeFirstAudio.ts";
import { createTurnTimer, type TurnTimer } from "./turnTiming.ts";

/** Every pass a simulated Run ran, in order, to one timer: the timings they complete. */
function timedRun<Raw>(
  passes: readonly SimulatedPass<unknown, Raw>[],
  firstAudioOutput: (raw: Raw) => string | null,
) {
  const timer = createTurnTimer(firstAudioOutput);

  return passes.flatMap((pass) => timer.pass(pass) ?? []);
}

/** The events of the passes that filed a participant's commit, in order. */
const commitsFiledOn = (passes: readonly SimulatedPass<unknown>[]) =>
  passes.flatMap((pass) =>
    pass.recordChange?.fact?.kind === "participant_commit" ? [pass.report.event] : [],
  );

describe("the turn timing of a Run on Gemini Live, with Gemini Live's own passes", () => {
  function onGemini(interruption: Interruption = "not_allowed") {
    const sim = onGeminiLive(providerLedDesign, withFarewell, interruption);
    const gemini = fakeGemini(sim, interruption);
    goLiveOnGemini(sim, gemini);

    return { sim, gemini };
  }

  /** Gemini speaks the opening asked for, which plays to its end. */
  function opening({ sim, gemini }: ReturnType<typeof onGemini>) {
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("Hello there.");
    gemini.finish();
    gemini.answer();
    sim.advance(2_000);
  }

  it("times a turn whose commit was filed when its first words were heard, from the turn's end to the first audio of the reply Gemini starts; the opening is not timed", () => {
    const run = onGemini();
    const { sim, gemini } = run;
    opening(run);
    gemini.speak();
    sim.advance(3_000);
    const endedAt = sim.now();
    gemini.endSpeech("I am fine.");
    sim.advance(400);
    gemini.startTurn(true);
    gemini.answer();
    gemini.produce("Good to hear.");

    // Gemini Live's order: the commit is filed as the words are first heard, and the turn's end
    // files nothing new.
    expect(commitsFiledOn(sim.passes())).toEqual(["participant_words_heard"]);
    expect(timedRun(sim.passes(), geminiLiveFirstAudio)).toEqual([
      {
        commitId: "input-1",
        outputId: "turn:2",
        step: "conversation",
        turnEndedAt: endedAt,
        firstOutputAt: endedAt + 400,
        latencyMs: 400,
      },
    ]);
  });

  it("times turns back to back from the latest, once: a reply Gemini starts with no turn since is not timed", () => {
    const run = onGemini();
    const { sim, gemini } = run;
    opening(run);
    gemini.speak();
    gemini.endSpeech("First.");
    sim.advance(1_000);
    gemini.speak();
    sim.advance(1_000);
    const endedAt = sim.now();
    gemini.endSpeech("Second.");
    sim.advance(700);
    gemini.startTurn(true);
    gemini.answer();
    gemini.produce("Both heard.");
    gemini.finish();
    gemini.answer();
    sim.advance(2_000);
    gemini.startTurn(true);
    gemini.answer();
    gemini.produce("Anything else?");

    expect(timedRun(sim.passes(), geminiLiveFirstAudio)).toEqual([
      expect.objectContaining({
        commitId: "input-2",
        outputId: "turn:2",
        turnEndedAt: endedAt,
        latencyMs: 700,
      }),
    ]);
  });

  it("not allowed: never counts speech leaked over the opening's turn: the opening's first audio after it times nothing", () => {
    const { sim, gemini } = onGemini("not_allowed");
    gemini.startTurn(false);
    gemini.answer();
    gemini.speak(true);
    gemini.endSpeech("Wait, sorry.");
    sim.advance(300);
    gemini.produce("Hello there.");

    expect(
      sim
        .stored()
        .record.transcript.flatMap((entry) =>
          entry.role === "participant" ? [entry.ignored] : [],
        ),
    ).toEqual([true]);
    expect(timedRun(sim.passes(), geminiLiveFirstAudio)).toEqual([]);
  });

  it("not allowed: speech leaked over the reply to a turn that counted never replaces that turn", () => {
    const run = onGemini("not_allowed");
    const { sim, gemini } = run;
    opening(run);
    gemini.speak();
    const endedAt = sim.now();
    gemini.endSpeech("I am fine.");
    gemini.startTurn(true);
    gemini.answer();
    sim.advance(500);
    gemini.speak(true);
    gemini.endSpeech("Oh, and also.");
    sim.advance(300);
    gemini.produce("Good to hear.");

    expect(timedRun(sim.passes(), geminiLiveFirstAudio)).toEqual([
      expect.objectContaining({
        commitId: "input-1",
        outputId: "turn:2",
        turnEndedAt: endedAt,
        latencyMs: 800,
      }),
    ]);
  });

  it("allowed: times a turn spoken over the agent, which cuts its reply, to the first audio of the reply after it", () => {
    const run = onGemini("allowed");
    const { sim, gemini } = run;
    opening(run);
    gemini.speak();
    gemini.endSpeech("I am fine.");
    gemini.startTurn(true);
    gemini.answer();
    gemini.produce("Good to hear. Now tell me");
    sim.advance(500);
    gemini.speak();
    sim.advance(1_000);
    const endedAt = sim.now();
    gemini.endSpeech("Sorry, one more thing.");
    sim.advance(350);
    gemini.startTurn(true);
    gemini.answer();
    gemini.produce("Of course.");

    expect(
      sim
        .stored()
        .record.transcript.flatMap((entry) => (entry.role === "agent" ? [entry.cut] : [])),
    ).toEqual([false, true]);
    expect(timedRun(sim.passes(), geminiLiveFirstAudio)).toEqual([
      expect.objectContaining({ commitId: "input-1", outputId: "turn:2", latencyMs: 0 }),
      expect.objectContaining({
        commitId: "input-2",
        outputId: "turn:3",
        turnEndedAt: endedAt,
        latencyMs: 350,
      }),
    ]);
  });

  it("never times the reply or the farewell once the agent's finish moved the Run into its closing", () => {
    const run = onGemini();
    const { sim, gemini } = run;
    opening(run);
    gemini.speak();
    gemini.endSpeech("I am fine.");
    gemini.startTurn(true);
    gemini.answer();
    gemini.call("finish");
    gemini.answer();
    gemini.produce("Thank you.");
    gemini.finish();
    gemini.answer();
    sim.advance(1_000);
    gemini.answer();
    gemini.startTurn(false);
    gemini.answer();
    gemini.produce("Goodbye.");

    expect(sim.stored().lifecycle.phase).toBe("closing");
    expect(timedRun(sim.passes(), geminiLiveFirstAudio)).toEqual([]);
  });
});

describe("the turn timing of a Run on Realtime, with Realtime's own passes", () => {
  function onOpenAi() {
    const sim = onRealtime(providerLedDesign, withFarewell);
    const openai = fakeOpenAi(sim);
    goLive(sim);
    openai.settle();
    openai.reply(openai.latest(), ["<question>"]);
    sim.advance(2_000);

    return { sim, openai };
  }

  it("times a turn whose commit was filed as it ended, from its end to the first audio of OpenAI's reply; the opening is not timed", () => {
    const { sim, openai } = onOpenAi();
    const endedAt = sim.now();
    const answer = openai.turn("<answer>");
    const reply = openai.latest();
    sim.advance(450);
    openai.speak(reply, ["<reply>"]);

    // Realtime's order: the commit is filed in the pass that ends the turn.
    expect(commitsFiledOn(sim.passes())).toEqual(["participant_turn_ended"]);
    expect(timedRun(sim.passes(), realtimeFirstAudio)).toEqual([
      {
        commitId: answer,
        outputId: reply,
        step: "conversation",
        turnEndedAt: endedAt,
        firstOutputAt: endedAt + 450,
        latencyMs: 450,
      },
    ]);
  });

  it("not allowed: never counts speech leaked over the reply, nor lets it replace the turn waiting", () => {
    const { sim, openai } = onOpenAi();
    const endedAt = sim.now();
    const answer = openai.turn("<answer>");
    const reply = openai.latest();
    sim.advance(200);
    const leak = openai.startSpeaking("<leaked words>");
    openai.endTurn(leak, "<leaked words>");
    openai.settle();
    sim.advance(100);
    openai.speak(reply, ["<reply>"]);

    expect(
      sim
        .stored()
        .record.transcript.flatMap((entry) =>
          entry.role === "participant"
            ? [{ commitId: entry.commitId, ignored: entry.ignored }]
            : [],
        ),
    ).toEqual([
      { commitId: answer, ignored: false },
      { commitId: leak, ignored: true },
    ]);
    expect(timedRun(sim.passes(), realtimeFirstAudio)).toEqual([
      expect.objectContaining({ commitId: answer, outputId: reply, turnEndedAt: endedAt }),
    ]);
  });
});

// Passes made by hand: what each pass handled, filed and left, and its driver message.

type Pass<Raw> = Readonly<{
  at: number;
  phase?: Phase;
  event?: RouteKey | null;
  fact?: RecordFact | null;
  message?: Raw | null;
}>;

/** Feeds the passes in order, and keeps each timing they complete. */
function timed<Raw>(timer: TurnTimer<Raw>, passes: readonly Pass<Raw>[]) {
  return passes.flatMap(
    (pass) =>
      timer.pass({
        at: pass.at,
        stored: { lifecycle: { phase: pass.phase ?? "live" } },
        report: { event: pass.event ?? null },
        recordChange: pass.fact === undefined || pass.fact === null ? null : { fact: pass.fact },
        message: pass.message ?? null,
      }) ?? [],
  );
}

const commit = (commitId: string, ignored = false, step = "conversation"): RecordFact => ({
  kind: "participant_commit",
  commitId,
  step,
  ignored,
});

/** On Realtime, a turn's end files its commit. */
const turnEnded = (at: number, commitId: string, ignored = false, phase: Phase = "live") =>
  ({
    at,
    phase,
    event: "participant_turn_ended",
    fact: commit(commitId, ignored),
  }) satisfies Pass<RealtimeRaw>;

/** OpenAI's reply's audio starts. */
const replyAudio = (at: number, responseId: string, phase: Phase = "live") =>
  ({
    at,
    phase,
    message: { type: "output_audio_buffer.started", response_id: responseId },
  }) satisfies Pass<RealtimeRaw>;

/** On Gemini Live, the turn's first words heard file its commit; its end files nothing new. */
const wordsHeard = (at: number, commitId: string, ignored = false, phase: Phase = "live") =>
  ({
    at,
    phase,
    event: "participant_words_heard",
    fact: commit(commitId, ignored),
  }) satisfies Pass<GeminiLiveRaw>;

const speechEnded = (at: number, phase: Phase = "live") =>
  ({ at, phase, event: "participant_turn_ended" }) satisfies Pass<GeminiLiveRaw>;

/** A Gemini model turn's first audio frame. */
const turnAudio = (at: number, turn: number, phase: Phase = "live") =>
  ({
    at,
    phase,
    message: { type: "model.audio", turn, startsAt: at },
  }) satisfies Pass<GeminiLiveRaw>;

describe("the Run's turn timing, by its rules", () => {
  it("times a live turn that counted from its end to the first audio of the reply that followed, with ids, its step and times only, whenever its commit was filed", () => {
    const timing = {
      commitId: "c-1",
      step: "conversation",
      turnEndedAt: 10_000,
      firstOutputAt: 10_620,
      latencyMs: 620,
    };

    expect(
      timed(createTurnTimer(realtimeFirstAudio), [
        turnEnded(10_000, "c-1"),
        replyAudio(10_620, "resp-1"),
      ]),
    ).toEqual([{ ...timing, outputId: "resp-1" }]);
    expect(
      timed(createTurnTimer(geminiLiveFirstAudio), [
        wordsHeard(7_000, "c-1"),
        speechEnded(10_000),
        turnAudio(10_620, 2),
      ]),
    ).toEqual([{ ...timing, outputId: "turn:2" }]);
  });

  it("times nothing for the opening reply, which follows no turn", () => {
    expect(timed(createTurnTimer(realtimeFirstAudio), [replyAudio(1_000, "resp-1")])).toEqual([]);
    expect(timed(createTurnTimer(geminiLiveFirstAudio), [turnAudio(1_000, 1)])).toEqual([]);
  });

  it("never times a commit the Run ignored, as leaked speech it does not allow, whichever pass filed it", () => {
    expect(
      timed(createTurnTimer(realtimeFirstAudio), [
        turnEnded(5_000, "c-leak", true),
        replyAudio(5_400, "resp-2"),
      ]),
    ).toEqual([]);
    expect(
      timed(createTurnTimer(geminiLiveFirstAudio), [
        wordsHeard(4_000, "c-leak", true),
        speechEnded(5_000),
        turnAudio(5_400, 2),
      ]),
    ).toEqual([]);
  });

  it("keeps a commit ignored when its turn's end files it again, as the Record keeps it", () => {
    expect(
      timed(createTurnTimer(geminiLiveFirstAudio), [
        wordsHeard(4_000, "c-leak", true),
        {
          at: 5_000,
          event: "participant_turn_ended",
          fact: commit("c-leak", false, "closing-question"),
        },
        turnAudio(5_400, 2),
      ]),
    ).toEqual([]);
  });

  it("times a turn with the step it ended in, when its end filed its commit again", () => {
    expect(
      timed(createTurnTimer(geminiLiveFirstAudio), [
        wordsHeard(4_000, "c-1"),
        { at: 5_000, event: "participant_turn_ended", fact: commit("c-1", false, "step-2") },
        turnAudio(5_400, 2),
      ]),
    ).toEqual([expect.objectContaining({ commitId: "c-1", step: "step-2", latencyMs: 400 })]);
  });

  it("times turns back to back from the latest, once: a later first audio with no turn since times nothing", () => {
    expect(
      timed(createTurnTimer(realtimeFirstAudio), [
        turnEnded(10_000, "c-1"),
        turnEnded(12_000, "c-2"),
        replyAudio(12_300, "resp-1"),
        replyAudio(14_000, "resp-2"),
      ]),
    ).toEqual([expect.objectContaining({ commitId: "c-2", outputId: "resp-1", latencyMs: 300 })]);
    expect(
      timed(createTurnTimer(geminiLiveFirstAudio), [
        wordsHeard(9_000, "c-1"),
        speechEnded(10_000),
        wordsHeard(11_000, "c-2"),
        speechEnded(12_000),
        turnAudio(12_300, 2),
        turnAudio(14_000, 3),
      ]),
    ).toEqual([expect.objectContaining({ commitId: "c-2", outputId: "turn:2", latencyMs: 300 })]);
  });

  it("an ignored commit after a turn that counted leaves that turn waiting", () => {
    expect(
      timed(createTurnTimer(realtimeFirstAudio), [
        turnEnded(10_000, "c-1"),
        turnEnded(10_500, "c-leak", true),
        replyAudio(10_900, "resp-1"),
      ]),
    ).toEqual([expect.objectContaining({ commitId: "c-1", turnEndedAt: 10_000, latencyMs: 900 })]);
    expect(
      timed(createTurnTimer(geminiLiveFirstAudio), [
        wordsHeard(9_000, "c-1"),
        speechEnded(10_000),
        wordsHeard(10_200, "c-leak", true),
        speechEnded(10_500),
        turnAudio(10_900, 2),
      ]),
    ).toEqual([expect.objectContaining({ commitId: "c-1", turnEndedAt: 10_000, latencyMs: 900 })]);
  });

  it("never ends a commit twice: a turn's end with no commit filed since the previous end times nothing", () => {
    expect(
      timed(createTurnTimer(geminiLiveFirstAudio), [
        wordsHeard(9_000, "c-1"),
        speechEnded(10_000),
        turnAudio(10_400, 2),
        speechEnded(12_000),
        turnAudio(12_500, 3),
      ]),
    ).toEqual([expect.objectContaining({ commitId: "c-1", outputId: "turn:2" })]);
  });

  it("never times a closing's farewell: leaving live clears the turn waiting, and audio outside live times nothing", () => {
    expect(
      timed(createTurnTimer(realtimeFirstAudio), [
        turnEnded(10_000, "c-1"),
        // The agent's `finish`: the Run moves into its closing.
        { at: 10_200, phase: "closing", event: "tool_call" },
        replyAudio(10_900, "resp-farewell", "closing"),
      ]),
    ).toEqual([]);
    expect(
      timed(createTurnTimer(realtimeFirstAudio), [
        turnEnded(10_000, "c-1"),
        replyAudio(10_900, "resp-farewell", "closing"),
        replyAudio(11_000, "resp-late", "live"),
      ]),
    ).toEqual([]);
  });

  it("never counts a turn that ends once the Run is no longer live, nor a commit heard before it left live", () => {
    expect(
      timed(createTurnTimer(realtimeFirstAudio), [
        turnEnded(10_000, "c-1", false, "closing"),
        replyAudio(10_400, "resp-1", "live"),
      ]),
    ).toEqual([]);
    expect(
      timed(createTurnTimer(geminiLiveFirstAudio), [
        wordsHeard(9_000, "c-1"),
        { at: 9_500, phase: "closing", event: "tool_call" },
        speechEnded(10_000, "live"),
        turnAudio(10_400, 2),
      ]),
    ).toEqual([]);
  });

  it("only a participant's commit is a turn: their words filed at a turn's end are not", () => {
    expect(
      timed(createTurnTimer(realtimeFirstAudio), [
        {
          at: 10_000,
          event: "participant_turn_ended",
          fact: {
            kind: "participant_text",
            commitId: "c-1",
            step: "conversation",
            text: "<answer>",
            ignored: false,
          },
        },
        replyAudio(10_400, "resp-1"),
      ]),
    ).toEqual([]);
  });

  it("a timer made after a restart has no turn waiting: it times nothing across the restart", () => {
    const before = createTurnTimer(geminiLiveFirstAudio);
    expect(timed(before, [wordsHeard(9_000, "c-1"), speechEnded(10_000)])).toEqual([]);
    expect(timed(createTurnTimer(geminiLiveFirstAudio), [turnAudio(10_400, 2)])).toEqual([]);
  });

  it("never times a latency below 0, should a first audio be handled at an earlier time", () => {
    expect(
      timed(createTurnTimer(realtimeFirstAudio), [
        turnEnded(10_000, "c-1"),
        replyAudio(9_990, "resp-1"),
      ]),
    ).toEqual([
      expect.objectContaining({ turnEndedAt: 10_000, firstOutputAt: 9_990, latencyMs: 0 }),
    ]);
  });
});
