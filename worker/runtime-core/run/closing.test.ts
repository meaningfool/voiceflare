import assert from "node:assert/strict";
import { test } from "vitest";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import { timerAt } from "../lifecycle/lifecycle.ts";
import type { DesignInput } from "../catalog.ts";
import type { DeliveredResult } from "../record/result.ts";
import {
  withClosingCap,
  withFarewell,
  withoutFarewell,
} from "../designs/api/inputSamples.testing.ts";
import { fakeOpenAi, goLive as goLiveOnRealtime, onRealtime } from "./realtime.testing.ts";

const input = () => withFarewell;

const cutReply = {
  role: "agent",
  step: "conversation",
  text: "<follow-up, half>",
  cut: true,
};

test("D28 · X3 · a reply still being produced when the closing's cutoff ends the Run is cut there and stays filed under the step it was created in, with the text it had submitted", () => {
  const realtime = onRealtime(providerLedDesign, input());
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
      .record.transcript.find((entry) => entry.role === "agent" && entry.outputId === reply),
    { ...cutReply, outputId: reply },
  );
});

/** Provider-led without and with a farewell: its sample input, and how a Run of it starts. */
const designs = [
  {
    name: "without farewell",
    input: withoutFarewell,
    realtime: (given: DesignInput) => onRealtime(providerLedDesign, given),
  },
  {
    name: "with farewell",
    input: withFarewell,
    realtime: (given: DesignInput) => onRealtime(providerLedDesign, given),
  },
] as const;

type DesignEntry = (typeof designs)[number];

/** When each Run's closing cutoff falls, counted from its closing's start at the time limit. */
function closingCaps(inputOf: (sample: DesignInput) => DesignInput): readonly number[] {
  return designs.map((entry) => {
    // The opening is spoken and played, then the time limit falls while nobody speaks.
    const realtime = entry.realtime(inputOf(entry.input));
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

test("D5 · D6 · the closing's cap: with or without a farewell, the time limit closes; the cap is 45 s when the input sets none, and the input's maximum closing duration when it sets one", () => {
  assert.deepEqual(
    closingCaps((sample) => sample),
    // Neither sample sets a cap.
    [45_000, 45_000],
  );
  assert.deepEqual(
    closingCaps((sample) => withClosingCap(sample, 12_000)),
    [12_000, 12_000],
  );
});

type Trigger = "finish" | "time_limit";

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
      entry.role === "agent" ? [{ step: entry.step, text: entry.text, cut: entry.cut }] : [],
    ),
  };
}

/**
 * The opening plays, the participant answers, and the reply OpenAI started at the answer's end
 * is speaking when the interview ends, by that reply's own `finish` call or by the
 * time limit. The rest of the reply follows and the browser plays it, then the closing.
 */
function endWhileSpeakingOnRealtime(entry: DesignEntry, trigger: Trigger): Ending {
  const sim = entry.realtime(entry.input);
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
  if (entry.name === "without farewell")
    assert.equal(sim.stored().lifecycle.finalOutput?.outputId, reply);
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
  assert.equal(timerAt(sim.stored().lifecycle, "MarginEnd"), sim.now() + 2_000);
  sim.advance(1_999);
  assert.equal(sim.stored().lifecycle.phase, "closing");
  sim.advance(1);
  openai.settle();

  return endingOf(sim);
}

test("D5 · D6 · E3 · E5 · no ending cuts the interviewer: with or without a farewell, finish and the time limit while the model speaks let its words finish, then the farewell plays if the input has one, and the end reason names the cause", () => {
  for (const entry of designs)
    for (const trigger of ["finish", "time_limit"] as const) {
      const step = "conversation";

      const expected: Ending = {
        endReason: trigger === "time_limit" ? "timebox_reached" : "agent_requested_end",
        warnings: [],
        interviewer: [
          { step, text: "<question 1>", cut: false },
          { step, text: "<words, half><words, end>", cut: false },
          ...(entry.name === "without farewell"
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

test("D5 · Realtime · a reply that only calls finish, with no words and no audio, has nothing left to play: a farewell is asked for at once, and a closing without one ends after the margin", () => {
  const outcomes = (["with farewell", "without farewell"] as const).map((name) => {
    const entry = designs.find((candidate) => candidate.name === name);

    if (entry === undefined) throw new Error(`no ${name}`);
    const sim = entry.realtime(entry.input);
    const openai = fakeOpenAi(sim);
    goLiveOnRealtime(sim);
    openai.settle();
    openai.reply(openai.latest(), ["<question 1>"]);
    openai.turn("<answer 1>");
    openai.settle();
    const reply = openai.latest();
    openai.call(reply, "finish");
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
    { name: "with farewell", farewellAsked: true, endReason: "agent_requested_end", warnings: [] },
    {
      name: "without farewell",
      farewellAsked: false,
      endReason: "agent_requested_end",
      warnings: [],
    },
  ]);
});
