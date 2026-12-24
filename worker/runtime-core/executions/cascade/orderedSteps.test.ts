/**
 * Ordered steps on Cascade end to end through the simulated host, with the fake Cascade driver and
 * its decision model (`run/cascade.testing.ts`): gated replies, silent observations and how they
 * stop being awaited, the recognition stream while one is awaited, the 3 s bound on each, and how
 * much of each cut output was delivered, as the Design hears it. What is judged is what the fake
 * says it was sent, the Run's phase and end, its Record, its clock and each pass's turn decision.
 */
import { describe, expect, it } from "vitest";
import { orderedSteps, sampleFarewell } from "../../designs/api/inputSamples.testing.ts";
import { orderedStepsDesign } from "../../designs/orderedSteps/design.ts";
import type { DesignInput } from "../../catalog.ts";
import {
  cascadeLabel,
  fakeCascade,
  goLiveOnCascade,
  onCascade,
  wordMs,
  type CascadeFake,
  type CascadeSimulation,
} from "../../run/cascade.testing.ts";
import { sealUsage } from "../../record/usage.ts";
import type { ObservationAnswer } from "../contract/events.ts";
import type { Interruption } from "../contract/interruption.ts";

/** The cushion, in ms, after the agent's output played before the gate opens again. */
const gateCushionMs = 180;

/** The prompt the model gives the first step: four words, a second of speech. */
const prompt = "Welcome, shall we start?";

function run(interruption: Interruption = "not_allowed", input: DesignInput = orderedSteps) {
  const sim = onCascade(orderedStepsDesign, input, interruption);
  const cascade = fakeCascade(sim);

  return { sim, cascade };
}

const labels = (sim: CascadeSimulation, from = 0) => sim.commands().slice(from).map(cascadeLabel);

/** Each turn decision the passes reported, in order. */
const decisions = (sim: CascadeSimulation) =>
  sim.passes().flatMap(({ report }) => (report.decision === null ? [] : [report.decision]));

/** The ids of the observation waits on the Run's clock. */
const observationWaits = (sim: CascadeSimulation) =>
  sim
    .run()
    .memory.clock.timers.map(({ timer }) => timer.id)
    .filter((id) => id.startsWith("observe:"));

/** The first step's prompt asked for, spoken and played to its end, and the gate open again. */
function promptPlayed(sim: CascadeSimulation, cascade: CascadeFake) {
  goLiveOnCascade(sim, cascade);
  cascade.reply(prompt);
  cascade.answer();
  cascade.speak("reply-1");
  cascade.answer();
  sim.advance(4 * wordMs + gateCushionMs);
  cascade.answer();
}

/** The participant says something, and their turn ends with those words. */
function answer(cascade: CascadeFake, words = "<answer>") {
  cascade.speakUp(words);
  cascade.endTurn(words);
  cascade.answer();
}

const no: ObservationAnswer = { kind: "boolean", value: false };
const yes: ObservationAnswer = { kind: "boolean", value: true };

/** A flow of one step that takes up to three turns. */
const threeTurns: DesignInput = {
  ...orderedSteps,
  steps: [{ id: "only", instructions: "Sample only instructions.", maxTurns: 3 }],
};

describe("gated replies and silent observations", () => {
  it("not allowed: a turn's end starts no reply; the decision model is asked silently while the recognition stream stays open, and only the Design's answer speaks, closing it", () => {
    const { sim, cascade } = run("not_allowed");
    promptPlayed(sim, cascade);
    const before = sim.commands().length;
    answer(cascade);
    const observing = labels(sim, before);
    const listeningWhileObserving = cascade.listening();
    const decided = sim.commands().length;
    cascade.settleObservation({ kind: "answer", answers: { wantsToStop: no } });
    cascade.answer();

    expect({
      observing,
      listeningWhileObserving,
      decided: labels(sim, decided),
      listening: cascade.listening(),
      asked: cascade.observations().map(({ request }) => request),
      reply: cascade.requests().at(-1),
      decisions: decisions(sim),
    }).toStrictEqual({
      observing: ["observe observation-1"],
      listeningWhileObserving: true,
      decided: ["respond reply-2", "deafen"],
      listening: false,
      asked: [
        {
          instructions: "Sample shared instructions.\n\nSample intro instructions.",
          history: [
            { role: "agent", text: prompt },
            { role: "participant", text: "<answer>" },
          ],
          questions: {
            wantsToStop: { kind: "boolean", description: "Sample wants to stop description." },
          },
        },
      ],
      reply: {
        instructions: "Sample shared instructions.\n\nSample topic instructions.",
        history: [
          { role: "agent", text: prompt },
          { role: "participant", text: "<answer>" },
        ],
        tools: [],
      },
      decisions: [
        {
          step: "intro",
          turn: 1,
          source: "observation",
          observations: { wantsToStop: { value: false } },
          outcome: "advance",
        },
      ],
    });
  });

  it.each(["allowed", "not_allowed"] as const)(
    "%s: speech that resumes the answer cancels the observation; its late answers change nothing, and the next commit, though blank, has the whole answer judged once",
    (interruption) => {
      const { sim, cascade } = run(interruption);
      promptPlayed(sim, cascade);
      answer(cascade, "<first part>");
      const resumedAt = sim.commands().length;
      cascade.speakUp("<more>");
      cascade.answer();
      const resumed = labels(sim, resumedAt);
      const listening = cascade.listening();
      cascade.endTurn("");
      cascade.answer();
      const stale = cascade.settleObservation({ kind: "answer", answers: { wantsToStop: yes } });
      const afterStale = { phase: sim.stored().lifecycle.phase, decisions: decisions(sim) };
      cascade.settleObservation({ kind: "answer", answers: { wantsToStop: no } });

      expect({
        resumed,
        listening,
        stale: stale?.cancelled,
        afterStale,
        observed: cascade.observations().map(({ observationId }) => observationId),
        decisions: decisions(sim).map(({ turn, outcome }) => ({ turn, outcome })),
        history: cascade.observations().at(-1)?.request.history,
      }).toStrictEqual({
        resumed: ["cancel observation observation-1"],
        listening: true,
        stale: true,
        afterStale: { phase: "live", decisions: [] },
        observed: ["observation-1", "observation-2"],
        decisions: [{ turn: 1, outcome: "advance" }],
        // Each commit stays its own turn, in commit order, as the Record files them.
        history: [
          { role: "agent", text: prompt },
          { role: "participant", text: "<first part>" },
        ],
      });
    },
  );

  it.each(["allowed", "not_allowed"] as const)(
    "%s: an answer resumed twice has each resumption cancel the observation awaited then, the one the commit before it asked for",
    (interruption) => {
      const { sim, cascade } = run(interruption);
      promptPlayed(sim, cascade);
      answer(cascade, "<first part>");
      const from = sim.commands().length;
      // Nothing answers the Runtime's commands between the two resumptions.
      cascade.speakUp("<second part>");
      cascade.endTurn("<second part>");
      cascade.speakUp("<third part>");

      expect({
        // Allowed, a fresh recognition stream opens at the turn's end besides.
        observing: labels(sim, from).filter((label) => label.includes("observ")),
        waits: observationWaits(sim),
        phase: sim.stored().lifecycle.phase,
      }).toStrictEqual({
        observing: [
          "cancel observation observation-1",
          "observe observation-2",
          "cancel observation observation-2",
        ],
        waits: [],
        phase: "live",
      });
    },
  );

  it("an observation unanswered for 3 s fails the Run, and a cancelled one's wait never fires", () => {
    const bounded = run();
    promptPlayed(bounded.sim, bounded.cascade);
    answer(bounded.cascade);
    bounded.sim.advance(2_999);
    const justBefore = bounded.sim.stored().lifecycle.phase;
    bounded.sim.advance(1);

    const cancelled = run();
    promptPlayed(cancelled.sim, cancelled.cascade);
    answer(cancelled.cascade);
    cancelled.cascade.speakUp("<more>");
    cancelled.cascade.answer();
    const waits = observationWaits(cancelled.sim);
    cancelled.sim.advance(5_000);

    const end = bounded.sim.stored().lifecycle.end;

    expect({
      justBefore,
      bounded: { reason: end?.reason, outcome: end?.outcome, cause: end?.cause },
      waits,
      cancelled: cancelled.sim.stored().lifecycle.phase,
    }).toStrictEqual({
      justBefore: "live",
      bounded: {
        reason: "runtime_failed",
        outcome: "failed",
        cause: "failure: provider_failure: observation_timeout",
      },
      waits: [],
      cancelled: "live",
    });
  });

  it("an observation's failure fails the Run, its answers must answer every question asked and nothing else, and a cancelled one's failure changes nothing", () => {
    const failing = (outcome: Parameters<CascadeFake["settleObservation"]>[0], cancel = false) => {
      const { sim, cascade } = run();
      promptPlayed(sim, cascade);
      answer(cascade);

      if (cancel) {
        cascade.speakUp("<more>");
        cascade.answer();
      }

      cascade.settleObservation(outcome);

      return sim.stored().lifecycle.end?.reason ?? sim.stored().lifecycle.phase;
    };

    expect([
      failing({ kind: "fail", code: "decision_model_unavailable" }),
      failing({ kind: "answer", answers: {} }),
      failing({ kind: "answer", answers: { wantsToStop: no, stepComplete: no } }),
      failing({ kind: "answer", answers: { wantsToStop: { ...no, probability: 1.5 } } }),
      failing({ kind: "fail", code: "decision_model_unavailable" }, true),
    ]).toStrictEqual([
      "runtime_failed",
      "runtime_failed",
      "runtime_failed",
      "runtime_failed",
      "live",
    ]);
  });

  it("leaving live while an observation is awaited cancels it and clears its wait: the time limit closes with the farewell, and a Stop ends the Run", () => {
    const timed = run("not_allowed", { ...orderedSteps, durationMs: 2_000 });
    promptPlayed(timed.sim, timed.cascade);
    answer(timed.cascade);
    const before = timed.sim.commands().length;
    timed.sim.advance(1_000);
    timed.cascade.answer();
    const closing = labels(timed.sim, before);
    const closingWaits = observationWaits(timed.sim);

    const stopped = run();
    promptPlayed(stopped.sim, stopped.cascade);
    answer(stopped.cascade);
    stopped.sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
    const stopWaits = observationWaits(stopped.sim);
    stopped.sim.advance(5_000);

    expect({
      closing,
      closingWaits,
      phase: timed.sim.stored().lifecycle.phase,
      stopWaits,
      stopped: stopped.sim.stored().lifecycle.end?.reason,
    }).toStrictEqual({
      closing: ["cancel observation observation-1", `say run:closing: ${sampleFarewell}`, "deafen"],
      closingWaits: [],
      phase: "closing",
      stopWaits: [],
      stopped: "participant_stopped",
    });
  });
});

/**
 * The model answers the oldest reply asked for with `text`, one word in 250 ms, which plays to its
 * end, and the gate's cushion after it passes.
 */
function replyPlayed(sim: CascadeSimulation, cascade: CascadeFake, text: string) {
  const outputId = cascade.reply(text);
  cascade.answer();
  cascade.speak(outputId ?? "");
  cascade.answer();
  sim.advance(text.split(" ").length * wordMs + gateCushionMs);
  cascade.answer();
}

/** The conversation each observation asked the decision model with, in order. */
const observedHistories = (cascade: CascadeFake) =>
  cascade.observations().map(({ request }) => request.history);

describe("the decision model reads the active step's conversation alone", () => {
  it("not allowed: each observation carries its step's prompts and answers, from its prompt on, and no earlier step's, while each reply reads the whole conversation", () => {
    const { sim, cascade } = run("not_allowed");
    promptPlayed(sim, cascade);
    answer(cascade, "<intro answer>");
    cascade.settleObservation({ kind: "answer", answers: { wantsToStop: no } });
    cascade.answer();
    replyPlayed(sim, cascade, "<topic prompt>");
    answer(cascade, "<topic answer>");
    cascade.settleObservation({ kind: "answer", answers: { stepComplete: no, wantsToStop: no } });
    cascade.answer();
    replyPlayed(sim, cascade, "<topic follow-up>");
    answer(cascade, "<second topic answer>");

    expect({
      observed: observedHistories(cascade),
      replies: cascade.requests().map(({ history }) => history),
      decisions: decisions(sim).map(({ step, turn, outcome }) => ({ step, turn, outcome })),
    }).toStrictEqual({
      observed: [
        // The first step's conversation starts with the call.
        [
          { role: "agent", text: prompt },
          { role: "participant", text: "<intro answer>" },
        ],
        // The second step's starts with its prompt: no word of the first step.
        [
          { role: "agent", text: "<topic prompt>" },
          { role: "participant", text: "<topic answer>" },
        ],
        [
          { role: "agent", text: "<topic prompt>" },
          { role: "participant", text: "<topic answer>" },
          { role: "agent", text: "<topic follow-up>" },
          { role: "participant", text: "<second topic answer>" },
        ],
      ],
      // The speaking model still reads the whole conversation.
      replies: [
        [],
        [
          { role: "agent", text: prompt },
          { role: "participant", text: "<intro answer>" },
        ],
        [
          { role: "agent", text: prompt },
          { role: "participant", text: "<intro answer>" },
          { role: "agent", text: "<topic prompt>" },
          { role: "participant", text: "<topic answer>" },
        ],
      ],
      decisions: [
        { step: "intro", turn: 1, outcome: "advance" },
        { step: "topic", turn: 1, outcome: "stay" },
      ],
    });
    // The Record keeps every turn, each under its step.
    expect(
      sim.stored().record.transcript.map((entry) => [entry.role, entry.step, entry.text]),
    ).toStrictEqual([
      ["agent", "intro", prompt],
      ["participant", "intro", "<intro answer>"],
      ["agent", "topic", "<topic prompt>"],
      ["participant", "topic", "<topic answer>"],
      ["agent", "topic", "<topic follow-up>"],
      ["participant", "topic", "<second topic answer>"],
    ]);
  });

  it("allowed: a step's prompt cut before it was heard, and asked again, stays in that step's conversation, the answer that cut it too", () => {
    const { sim, cascade } = run("allowed");
    promptPlayed(sim, cascade);
    answer(cascade, "<intro answer>");
    cascade.settleObservation({ kind: "answer", answers: { wantsToStop: no } });
    cascade.answer();
    // The second step's prompt plays for 300 ms, one word of it heard, when the participant speaks.
    cascade.reply("<topic> <prompt> <cut> <early>");
    cascade.answer();
    cascade.play("reply-2");
    cascade.answer();
    sim.advance(300);
    answer(cascade, "<over the prompt>");
    replyPlayed(sim, cascade, "<topic prompt again>");
    answer(cascade, "<topic answer>");

    expect({
      observed: observedHistories(cascade),
      decisions: decisions(sim).map(({ step, turn, outcome }) => ({ step, turn, outcome })),
    }).toStrictEqual({
      observed: [
        [
          { role: "agent", text: prompt },
          { role: "participant", text: "<intro answer>" },
        ],
        [
          { role: "agent", text: "<topic>" },
          { role: "participant", text: "<over the prompt>" },
          { role: "agent", text: "<topic prompt again>" },
          { role: "participant", text: "<topic answer>" },
        ],
      ],
      decisions: [
        { step: "intro", turn: 1, outcome: "advance" },
        { step: "topic", turn: 0, outcome: "reask_unheard" },
      ],
    });
  });

  it("allowed: the first step's conversation starts with the call, an answer that cut the opening before it was heard included", () => {
    const { sim, cascade } = run("allowed");
    goLiveOnCascade(sim, cascade);
    answer(cascade, "<before the opening>");
    // The model answers the opening, cut before it started, then its prompt asked again.
    cascade.reply(prompt);
    cascade.answer();
    replyPlayed(sim, cascade, prompt);
    answer(cascade, "<intro answer>");

    expect(observedHistories(cascade)).toStrictEqual([
      [
        { role: "participant", text: "<before the opening>" },
        { role: "agent", text: prompt },
        { role: "participant", text: "<intro answer>" },
      ],
    ]);
  });
});

describe("what the Design hears of a cut output", () => {
  it("allowed: an opening cut before its audio started was not heard: no transcript entry, and the answer has it asked again, not judged", () => {
    const { sim, cascade } = run("allowed");
    goLiveOnCascade(sim, cascade);
    answer(cascade);

    expect({
      agent: sim.stored().record.transcript.filter((entry) => entry.role === "agent"),
      commands: labels(sim),
      decisions: decisions(sim),
    }).toStrictEqual({
      agent: [],
      commands: ["respond reply-1", "listen", "cancel reply-1", "listen", "respond reply-2"],
      decisions: [{ step: "intro", turn: 0, source: "deterministic", outcome: "reask_unheard" }],
    });
  });

  it("allowed: hears the cut before the rest of the message whose speech cut it, even when one turn's end brings the speech and its words at once", () => {
    const { sim, cascade } = run("allowed");
    goLiveOnCascade(sim, cascade);
    cascade.reply(prompt);
    cascade.answer();
    cascade.play("reply-1");
    const from = sim.passes().length;
    sim.advance(600);
    sim.raw({ type: "input.ended", text: "<answer>" });
    const events = sim
      .passes()
      .slice(from)
      .map(({ report }) => report.event)
      .filter((event) => event !== "timer_fired:performer");
    cascade.answer();

    expect(events).toEqual([
      "participant_started_speaking",
      "output_delivery_cut",
      "participant_words_heard",
      "participant_turn_ended",
      "participant_text_final",
    ]);
    // 600 ms in, two words heard: the prompt counts as delivered, and the answer is judged.
    expect(cascade.observations().map(({ observationId }) => observationId)).toEqual([
      "observation-1",
    ]);
  });

  it("an opening whose speech ended with no audio was not heard: the answer has it asked again", () => {
    const { sim, cascade } = run();
    goLiveOnCascade(sim, cascade);
    cascade.reply("");
    cascade.answer();
    cascade.speak("reply-1");
    cascade.answer();
    sim.advance(gateCushionMs);
    cascade.answer();
    answer(cascade);

    expect({ observations: cascade.observations().length, decisions: decisions(sim) }).toEqual({
      observations: 0,
      decisions: [{ step: "intro", turn: 0, source: "deterministic", outcome: "reask_unheard" }],
    });
  });

  it("allowed: a follow-up cut before its end, then a blank commit, has the step spoken again with its turns unchanged, so the call never stalls", () => {
    const { sim, cascade } = run("allowed", threeTurns);
    promptPlayed(sim, cascade);
    answer(cascade);
    cascade.settleObservation({ kind: "answer", answers: { stepComplete: no, wantsToStop: no } });
    cascade.answer();
    cascade.speakUp("<over the follow-up>");
    cascade.endTurn("");
    cascade.answer();

    expect({
      replies: cascade.requests().length,
      decisions: decisions(sim).map(({ turn, outcome }) => ({ turn, outcome })),
      cut: cascade.outputs().find(({ outputId }) => outputId === "reply-2")?.cancelled,
    }).toStrictEqual({
      replies: 3,
      decisions: [
        { turn: 1, outcome: "stay" },
        { turn: 1, outcome: "stay" },
      ],
      cut: true,
    });
  });
});

describe("the decision model's usage", () => {
  /** The decision model's tokens for an observation, as the driver settles them. */
  const tokens = (observationId: string) =>
    ({
      type: "usage",
      componentRole: "decision_model",
      key: `decision_model:${observationId}`,
      usage: {
        status: "valid",
        observations: [
          {
            componentRole: "decision_model",
            provider: "cerebras",
            model: "qwen-3.8-27b",
            measure: "input_text",
            unit: "token",
            quantity: 180,
          },
        ],
      },
    }) as const;

  const usageOf = (sim: CascadeSimulation) => sim.stored().record.usage;

  it("is expected from the observation's start, under its id, and settled by its answer's tokens: the result's usage is complete", () => {
    const { sim, cascade } = run("not_allowed");
    promptPlayed(sim, cascade);
    answer(cascade);
    const asked = usageOf(sim).pending;
    sim.raw(tokens("observation-1"));
    cascade.settleObservation({ kind: "answer", answers: { wantsToStop: no } });
    cascade.answer();

    expect({
      asked,
      pending: usageOf(sim).pending,
      sealed: sealUsage(usageOf(sim)),
    }).toStrictEqual({
      asked: [{ componentRole: "decision_model", key: "decision_model:observation-1" }],
      pending: [],
      sealed: {
        completeness: "complete",
        observations: tokens("observation-1").usage.observations,
      },
    });
  });

  it.each(["not_allowed", "allowed"] as const)(
    "%s: is unknown once speech that counts cancels the observation, as the driver settles it when it aborts the request: the result's usage is incomplete",
    (interruption) => {
      const { sim, cascade } = run(interruption);
      promptPlayed(sim, cascade);
      answer(cascade);
      cascade.speakUp("<more>");
      cascade.answer();
      const cancelled = labels(sim).includes("cancel observation observation-1");
      sim.raw({
        type: "usage",
        componentRole: "decision_model",
        key: "decision_model:observation-1",
        usage: { status: "invalid" },
      });

      expect({
        cancelled,
        pending: usageOf(sim).pending,
        completeness: sealUsage(usageOf(sim)).completeness,
      }).toStrictEqual({ cancelled: true, pending: [], completeness: "incomplete" });
    },
  );

  it("is none for a purely deterministic input: one turn a step and no early stop ask the decision model nothing", () => {
    const deterministic: DesignInput = {
      contract: "ordered-steps-input/v1",
      durationMs: 60_000,
      farewell: sampleFarewell,
      steps: [
        { id: "first", instructions: "Sample first instructions." },
        { id: "second", instructions: "Sample second instructions." },
      ],
    };
    const { sim, cascade } = run("not_allowed", deterministic);
    promptPlayed(sim, cascade);
    answer(cascade);
    cascade.reply("Second question?");
    cascade.answer();
    cascade.speak("reply-2");
    cascade.answer();
    sim.advance(2 * wordMs + gateCushionMs);
    cascade.answer();
    answer(cascade);

    expect({
      observations: cascade.observations(),
      observe: labels(sim).filter((label) => label.startsWith("observe")),
      decisions: decisions(sim).map(({ source, outcome }) => [source, outcome]),
      decisionModel: [...usageOf(sim).pending, ...usageOf(sim).observations].filter(
        ({ componentRole }) => componentRole === "decision_model",
      ),
    }).toStrictEqual({
      observations: [],
      observe: [],
      decisions: [
        ["deterministic", "advance"],
        ["deterministic", "finish"],
      ],
      decisionModel: [],
    });
  });

  it("stays expected, so incomplete, for an observation whose driver never settled it, as after a restart", () => {
    const { sim, cascade } = run("not_allowed");
    promptPlayed(sim, cascade);
    answer(cascade);

    expect(sealUsage(usageOf(sim)).completeness).toBe("incomplete");
  });
});
