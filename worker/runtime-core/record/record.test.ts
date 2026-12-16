import { expect, test } from "vitest";
import { goLive, scenario, settleEnding } from "../run/scenario.testing.ts";
import { createRecord, recordStep, type RecordFact, type RecordInput } from "./record.ts";

type CutFact = RecordInput["cut"][number];

/** One pass's filing: a fact, the outputs cut in it, nothing else. */
const filing = (fact: RecordFact | null, cut: readonly CutFact[] = []) => ({
  fact,
  cut,
  warnings: [],
  diagnostic: null,
  ended: null,
});

test("X3 · #10 · an output cut before its end keeps the text it had then, marked cut: the text its end files later, the same cut again, or a later cut change neither", () => {
  const passes = [
    filing({ kind: "agent_words", outputId: "out-1", replyId: "resp-1" }),
    filing(null, [{ outputId: "out-1", step: "step-1", text: "<heard part>" }]),
    filing({
      kind: "agent_text",
      outputId: "out-1",
      step: "step-1",
      text: "<whole reply>",
    }),
    filing(null, [{ outputId: "out-1", step: "step-1", text: "<heard part> <more>" }]),
  ];
  const record = passes.reduce(recordStep, createRecord());
  const entry = { role: "agent", outputId: "out-1", step: "step-1" } as const;

  expect(record.transcript).toStrictEqual([{ ...entry, text: "<heard part>", cut: true }]);

  // An output whose text was filed before its cut keeps that text, marked cut.
  const ended = [
    filing({
      kind: "agent_text",
      outputId: "out-1",
      step: "step-1",
      text: "<whole reply>",
    }),
    filing(null, [{ outputId: "out-1", step: "step-1", text: "<heard part>" }]),
  ].reduce(recordStep, createRecord());

  expect(ended.transcript).toStrictEqual([{ ...entry, text: "<whole reply>", cut: true }]);

  // An output cut before any words streamed keeps "" even if another CutFact arrives later.
  const emptyCut = recordStep(
    createRecord(),
    filing(null, [{ outputId: "out-1", step: "step-1", text: "" }]),
  );
  const afterSecondCut = recordStep(
    emptyCut,
    filing(null, [{ outputId: "out-1", step: "step-1", text: "<late text>" }]),
  );

  expect(afterSecondCut).toBe(emptyCut);
  expect(afterSecondCut.transcript).toStrictEqual([{ ...entry, text: "", cut: true }]);
});

test("D12 · D14 · late provider facts after the Run ended change neither the frozen result nor what a restart delivers again", () => {
  const sim = scenario();
  goLive(sim);
  sim.raw({ type: "output_started", outputId: "out-1" });
  sim.raw({ type: "output_ended", outputId: "out-1", text: "<question>" });
  sim.raw({ type: "output_played", outputId: "out-1" });
  sim.raw({ type: "turn_ended" });
  sim.raw({ type: "transcript", text: "<answer>" });
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  settleEnding(sim);
  const frozen = sim.stored().record;
  sim.raw(
    { type: "output_ended", outputId: "out-2", text: "<late words>" },
    { type: "turn_ended" },
    { type: "transcript", text: "<late answer>" },
    {
      type: "tool_call",
      callId: "call-9",
      name: "next_question",
      outputId: "out-2",
    },
  );
  const { transcript, toolCalls, warnings } = sim.stored().record;
  expect({ transcript, toolCalls, warnings }).toStrictEqual({
    transcript: frozen.transcript,
    toolCalls: frozen.toolCalls,
    warnings: frozen.warnings,
  });
  sim.restart();
  // The attempt in flight was lost with the Runtime: it goes again when its retry falls due (D27).
  sim.advance(6_000);

  expect(sim.deliveries().length).toBe(2);
  expect(sim.deliveries()[1]).toStrictEqual(sim.deliveries()[0]);
  expect(sim.deliveries()[0]?.transcript).toStrictEqual([
    {
      role: "agent",
      outputId: "out-1",
      step: "step-1",
      text: "<question>",
      cut: false,
    },
    {
      role: "participant",
      commitId: "commit-1",
      step: "step-1",
      text: "<answer>",
      ignored: false,
    },
    {
      role: "agent",
      outputId: "out-2",
      step: "step-1",
      text: "",
      cut: true,
    },
  ]);
});
