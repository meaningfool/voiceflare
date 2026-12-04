import assert from "node:assert/strict";
import { test } from "vitest";
import { goodbyeDesign } from "../designs/goodbye/design.ts";
import { originalDesign } from "../designs/original/design.ts";
import { questionsDesign } from "../designs/questions/design.ts";
import { timerAt } from "../lifecycle/lifecycle.ts";
import type { DesignInput } from "../catalog.ts";
import type { DeliveredResult } from "../record/result.ts";
import {
  answerEnding,
  feed,
  goLive as goLiveOnCascade,
  onCascade,
  recorded,
  sample,
  sampleWithClosingCap,
} from "./cascade.testing.ts";
import { fakeOpenAi, goLive as goLiveOnRealtime, onRealtime } from "./realtime.testing.ts";

const input = () => sample("questions-interview-input/v1");

const cutReply = {
  role: "interviewer",
  step: "question-1",
  text: "<follow-up, half>",
  cut: true,
};

test("D28 · X3 · a reply still being produced when the closing's cutoff ends the Run is cut there and stays filed under the step it was created in, with the text it had submitted, on both executions", () => {
  const cascade = onCascade(questionsDesign, input());
  goLiveOnCascade(cascade);
  feed(cascade, recorded.modelReply("out-1", ["<question 1>"]), recorded.delivered("out-1", 1_000));
  cascade.advance(1_000);
  feed(cascade, recorded.participantTurn(["<answer 1>"]));
  feed(cascade, recorded.modelReply("out-2", ["<follow-up, half>"]).slice(0, 1));
  cascade.advance(60_000 - cascade.now());
  feed(cascade, recorded.finalized());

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
  assert.deepEqual(
    [cascade, realtime].map((sim) => sim.stored().lifecycle.phase),
    ["closing", "closing"],
  );
  cascade.advance(45_000);
  realtime.advance(45_000);
  assert.deepEqual(
    [cascade, realtime].map((sim) => sim.stored().lifecycle.phase),
    ["ending", "ending"],
  );
  assert.deepEqual(
    [
      cascade
        .stored()
        .record.transcript.find(
          (entry) => entry.role === "interviewer" && entry.outputId === "out-2",
        ),
      realtime
        .stored()
        .record.transcript.find(
          (entry) => entry.role === "interviewer" && entry.outputId === reply,
        ),
    ],
    [
      { ...cutReply, outputId: "out-2" },
      { ...cutReply, outputId: reply },
    ],
  );
});

/** Each design, its sample's contract, and how a Run of it starts on each execution. */
const designs = [
  {
    name: "original",
    contract: "original-interview-input/v1",
    cascade: (given: DesignInput) => onCascade(originalDesign, given),
    realtime: (given: DesignInput) => onRealtime(originalDesign, given),
  },
  {
    name: "goodbye",
    contract: "goodbye-interview-input/v1",
    cascade: (given: DesignInput) => onCascade(goodbyeDesign, given),
    realtime: (given: DesignInput) => onRealtime(goodbyeDesign, given),
  },
  {
    name: "questions",
    contract: "questions-interview-input/v1",
    cascade: (given: DesignInput) => onCascade(questionsDesign, given),
    realtime: (given: DesignInput) => onRealtime(questionsDesign, given),
  },
] as const;

type DesignEntry = (typeof designs)[number];

/** When each Run's closing cutoff falls, counted from its closing's start at the time limit. */
function closingCaps(inputOf: (contract: string) => DesignInput): readonly number[] {
  return designs.flatMap((entry) => {
    // The opening is spoken and played, then the time limit falls while nobody speaks.
    const cascade = entry.cascade(inputOf(entry.contract));
    goLiveOnCascade(cascade);
    feed(cascade, recorded.modelReply("out-1", ["<question 1>"]), recorded.delivered("out-1", 0));
    cascade.advance(60_000);

    const realtime = entry.realtime(inputOf(entry.contract));
    const openai = fakeOpenAi(realtime);
    goLiveOnRealtime(realtime);
    openai.settle();
    openai.reply(openai.latest(), ["<question 1>"]);
    realtime.advance(60_000);

    return [cascade, realtime].map((sim) => {
      const { lifecycle } = sim.stored();

      if (lifecycle.phase !== "closing") throw new Error(`${entry.name} did not close`);

      return (timerAt(lifecycle, "ClosingCutoff") ?? Number.NaN) - 60_000;
    });
  });
}

test("D5 · D6 · the closing's cap: every design, Original included, closes on the time limit, on both executions; Original's is 45 s when its input sets none, and each design's is its input's maximum closing duration when it sets one", () => {
  assert.deepEqual(
    closingCaps(sample),
    // Goodbye's and Questions' samples set 45 s, as Lab does by default; Original's sets none.
    [45_000, 45_000, 45_000, 45_000, 45_000, 45_000],
  );
  assert.deepEqual(
    closingCaps((contract) => sampleWithClosingCap(contract, 12_000)),
    [12_000, 12_000, 12_000, 12_000, 12_000, 12_000],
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
 * On Cascade: the opening plays, the participant answers, and the reply to the answer has
 * produced its first half when the interview ends, by that reply's own `finish_interview` call
 * or by the time limit. The rest of the reply follows and the browser plays it, then the closing.
 */
function endWhileSpeakingOnCascade(entry: DesignEntry, trigger: Trigger): Ending {
  const sim = entry.cascade(sample(entry.contract));
  goLiveOnCascade(sim);
  feed(sim, recorded.modelReply("out-1", ["<question 1>"]), recorded.delivered("out-1", 1_000));
  sim.advance(1_000);
  feed(sim, recorded.participantTurn(["<answer 1>"]));
  const calls = trigger === "finish_interview" ? [{ callId: "call-1", name: trigger }] : [];
  const [half, ...rest] = recorded.modelReply("out-2", ["<words, half>", "<words, end>"], calls);
  feed(sim, half === undefined ? [] : [half]);

  // The time limit, or the call after the reply's words.
  if (trigger === "time_limit") sim.advance(60_000 - sim.now());
  else feed(sim, rest.slice(0, 2));

  assert.equal(sim.stored().lifecycle.phase, "closing");
  const closed = sim.commands().length;

  const farewell = () =>
    sim
      .commands()
      .some((command) => command.op === "synthesize" && command.outputId === "run:closing");

  feed(sim, recorded.finalized(), trigger === "time_limit" ? rest : rest.slice(2));
  // The farewell waits for the reply's end to be delivered.
  assert.equal(farewell(), false, "a farewell before the reply's end");
  feed(sim, recorded.delivered("out-2", sim.now() + 4_000));

  if (farewell()) feed(sim, recorded.delivered("run:closing", sim.now() + 6_000));
  sim.advance(8_000);
  answerEnding(sim, closed);

  return endingOf(sim);
}

/** On Realtime, the same: the reply OpenAI started at the answer's end is speaking. */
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

test("D5 · D6 · E3 · E5 · no ending cuts the interviewer: on every design and both executions, finish_interview and the time limit while the model speaks let its words finish, then the closing sentence plays if the design has one, and the end reason names the cause", () => {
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
        [endWhileSpeakingOnCascade(entry, trigger), endWhileSpeakingOnRealtime(entry, trigger)],
        [expected, expected],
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
