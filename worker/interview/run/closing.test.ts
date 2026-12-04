import assert from "node:assert/strict";
import { test } from "vitest";
import { goodbyeDesign } from "../designs/goodbye/design.ts";
import { originalDesign } from "../designs/original/design.ts";
import { questionsDesign } from "../designs/questions/design.ts";
import { timerAt } from "../lifecycle/lifecycle.ts";
import type { DesignInput } from "../catalog.ts";
import type { DeliveredResult } from "../record/result.ts";
import { sample, sampleWithClosingCap } from "../designs/api/inputSamples.testing.ts";
import { fakeOpenAi, goLive as goLiveOnRealtime, onRealtime } from "./realtime.testing.ts";

const input = () => sample("questions-interview-input/v1");

const cutReply = {
  role: "interviewer",
  step: "question-1",
  text: "<follow-up, half>",
  cut: true,
};

test("D28 · X3 · a reply still being produced when the closing's cutoff ends the Run is cut there and stays filed under the step it was created in, with the text it had submitted", () => {
  const realtime = onRealtime(questionsDesign, input());
  const openai = fakeOpenAi(realtime);
  goLiveOnRealtime(realtime);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  openai.turn("<answer 1>");
  openai.settle();
  const reply = openai.latest();
  openai.speak(reply, ["<follow-up, half>"]);
  realtime.advance(60_000 - realtime.now());
  openai.settle();

  // The closing lets the reply play on (D5); the sample's 45 s cap runs out before it ends.
  assert.equal(realtime.stored().lifecycle.phase, "closing");
  realtime.advance(45_000);
  assert.equal(realtime.stored().lifecycle.phase, "ending");
  assert.deepEqual(
    realtime
      .stored()
      .record.transcript.find((entry) => entry.role === "interviewer" && entry.outputId === reply),
    { ...cutReply, outputId: reply },
  );
});

/** Each design, its sample's contract, and how a Run of it starts. */
const designs = [
  {
    name: "original",
    contract: "original-interview-input/v1",
    realtime: (given: DesignInput) => onRealtime(originalDesign, given),
  },
  {
    name: "goodbye",
    contract: "goodbye-interview-input/v1",
    realtime: (given: DesignInput) => onRealtime(goodbyeDesign, given),
  },
  {
    name: "questions",
    contract: "questions-interview-input/v1",
    realtime: (given: DesignInput) => onRealtime(questionsDesign, given),
  },
] as const;

type DesignEntry = (typeof designs)[number];

/** When each Run's closing cutoff falls, counted from its closing's start at the time limit. */
function closingCaps(inputOf: (contract: string) => DesignInput): readonly number[] {
  return designs.map((entry) => {
    // The opening is spoken and played, then the time limit falls while nobody speaks.
    const realtime = entry.realtime(inputOf(entry.contract));
    const openai = fakeOpenAi(realtime);
    goLiveOnRealtime(realtime);
    openai.settle();
    openai.reply(openai.latest(), ["<question 1>"]);
    realtime.advance(60_000);

    const { lifecycle } = realtime.stored();

    if (lifecycle.phase !== "closing") throw new Error(`${entry.name} did not close`);

    return (timerAt(lifecycle, "ClosingCutoff") ?? Number.NaN) - 60_000;
  });
}

test("D5 · D6 · the closing's cap: every design, Original included, closes on the time limit; Original's is 45 s when its input sets none, and each design's is its input's maximum closing duration when it sets one", () => {
  assert.deepEqual(
    closingCaps(sample),
    // Goodbye's and Questions' samples set 45 s, as Lab does by default; Original's sets none.
    [45_000, 45_000, 45_000],
  );
  assert.deepEqual(
    closingCaps((contract) => sampleWithClosingCap(contract, 12_000)),
    [12_000, 12_000, 12_000],
  );
});

type Trigger = "finish_interview" | "time_limit";

/** What a Run ended with, and its interviewer turns: their step, their text, whether cut. */
type Ending = Readonly<{
  endReason: string;
  warnings: readonly string[];
  interviewer: readonly Readonly<{ step: string; text: string; cut: boolean }>[];
}>;

function endingOf(sim: Readonly<{ deliveries(): readonly DeliveredResult[] }>): Ending {
  const [result] = sim.deliveries();

  if (result === undefined) throw new Error("no result delivered");

  return {
    endReason: result.endReason,
    warnings: result.warnings,
    interviewer: result.transcript.flatMap((entry) =>
      entry.role === "interviewer" ? [{ step: entry.step, text: entry.text, cut: entry.cut }] : [],
    ),
  };
}

/**
 * The opening plays, the participant answers, and the reply OpenAI started at the answer's end
 * is speaking when the interview ends, by that reply's own `finish_interview` call or by the
 * time limit. The rest of the reply follows and the browser plays it, then the closing.
 */
function endWhileSpeakingOnRealtime(entry: DesignEntry, trigger: Trigger): Ending {
  const sim = entry.realtime(sample(entry.contract));
  const openai = fakeOpenAi(sim);
  goLiveOnRealtime(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  openai.turn("<answer 1>");
  openai.settle();
  const reply = openai.latest();
  openai.speak(reply, ["<words, half>"]);

  if (trigger === "time_limit") sim.advance(60_000 - sim.now());
  else openai.call(reply, trigger);

  assert.equal(sim.stored().lifecycle.phase, "closing");
  openai.settle();
  openai.speak(reply, ["<words, end>"]);
  openai.finish(reply);
  sim.advance(3_000);
  openai.settle();
  // The farewell is asked for only once the reply has played.
  assert.equal(openai.latest(), reply, "a farewell before the reply played");
  openai.play(reply);
  openai.settle();

  if (openai.latest() !== reply) openai.reply(openai.latest(), ["Thank you. Goodbye."]);
  sim.advance(2_000);
  openai.settle();

  return endingOf(sim);
}

test("D5 · D6 · E3 · E5 · no ending cuts the interviewer: on every design, finish_interview and the time limit while the model speaks let its words finish, then the closing sentence plays if the design has one, and the end reason names the cause", () => {
  for (const entry of designs)
    for (const trigger of ["finish_interview", "time_limit"] as const) {
      const step = entry.name === "questions" ? "question-1" : "interviewing";

      const expected: Ending = {
        endReason: trigger === "time_limit" ? "timebox_reached" : "agent_requested_end",
        warnings: [],
        interviewer: [
          { step, text: "<question 1>", cut: false },
          { step, text: "<words, half><words, end>", cut: false },
          ...(entry.name === "original"
            ? []
            : [{ step: "closing", text: "Thank you. Goodbye.", cut: false }]),
        ],
      };

      assert.deepEqual(
        endWhileSpeakingOnRealtime(entry, trigger),
        expected,
        `${entry.name}, ${trigger}`,
      );
    }
});

test("D5 · Realtime · a reply that only calls finish_interview, with no words and no audio, has nothing left to play: Goodbye's farewell is asked for at once, and Original's closing ends after the margin", () => {
  const outcomes = (["goodbye", "original"] as const).map((name) => {
    const entry = designs.find((candidate) => candidate.name === name);

    if (entry === undefined) throw new Error(`no ${name}`);
    const sim = entry.realtime(sample(entry.contract));
    const openai = fakeOpenAi(sim);
    goLiveOnRealtime(sim);
    openai.settle();
    openai.reply(openai.latest(), ["<question 1>"]);
    openai.turn("<answer 1>");
    openai.settle();
    const reply = openai.latest();
    openai.call(reply, "finish_interview");
    openai.finish(reply);
    openai.settle();
    const farewellAsked = openai.latest() !== reply;

    if (farewellAsked) openai.reply(openai.latest(), ["Thank you. Goodbye."]);
    sim.advance(2_000);
    openai.settle();

    const { endReason, warnings } = endingOf(sim);

    return { name, farewellAsked, endReason, warnings };
  });

  // Within the margin after the reply's end: no wait for the closing's cutoff, no warning.
  assert.deepEqual(outcomes, [
    { name: "goodbye", farewellAsked: true, endReason: "agent_requested_end", warnings: [] },
    { name: "original", farewellAsked: false, endReason: "agent_requested_end", warnings: [] },
  ]);
});
