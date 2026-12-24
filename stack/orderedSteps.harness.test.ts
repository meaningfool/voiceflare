// Ordered steps on Cascade over `ws-media-v1`, on the harness's shared stage, which runs the stack
// as `alchemy dev` runs it (stack/harness.globalSetup.ts), on the stand-in at Cascade's providers'
// edge (stack/harness.setup.ts), which hears the turns its script names and whose decision model
// answers from the participant's words, accounting 10 input tokens for each turn it was sent: a
// Run moves through its steps by its rule and its decision model's answers, on Cerebras, each
// observation sent the active step's conversation alone, with no tool offered to any reply, and
// stops early when the participant asks, on TypeSafe's Jev, each turn's decision logged, Jev's with
// its probabilities of true, and the decision model's tokens in Lab's result; and a decision model
// that never answers fails the Run at the Run's own 3 s wait for it, the one clock on an
// observation. A file of its own, so that it runs alongside Cascade's provider-led tests
// (stack/cascade.harness.test.ts).
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { LabRunDetail } from "../worker/shared/contracts/labApi.ts";
import {
  attachMedia,
  attachmentTokenOf,
  cascadeSettings,
  controls,
  jsonBody,
  labRun,
  postJson,
  records,
  request,
  sharedStageUrls,
  test,
  until,
} from "./harness.ts";

const urls = sharedStageUrls;

/** The stand-in's marker: its model calls `finish` with any reply offered it. */
const finishMarker = "[stand-in:finish]";

/** Lab's whole record of a Run, its transcript and Runtime's result among it. */
const labDetail = (lab: string, runId: string) =>
  Effect.flatMap(request(`${lab}/_api/runs/${runId}`), (answer) =>
    jsonBody(LabRunDetail)(answer.body),
  ).pipe(Effect.orDie);

/** A decision model's settings, as a Start names them. */
type DecisionModelSettings = Readonly<{
  provider: string;
  model: string;
  reasoningEffort?: string;
  threshold?: number;
}>;

/** Cerebras's decision model, as a Start names it. */
const cerebrasDecisionModel = {
  provider: "cerebras",
  model: "qwen-3.8-27b",
  reasoningEffort: "none",
};

/** TypeSafe's Jev, as a Start names it, at the threshold the catalog recommends. */
const typesafeDecisionModel = { provider: "typesafe", model: "jev-latest", threshold: 0.5 };

/**
 * Starts an ordered-steps Run on Cascade through Lab over `ws-media-v1`, with Cascade's settings
 * and `decisionModel`, in English, with the stand-in's script of the turns it hears in its shared
 * instructions, and a `finish` marker that would end the Run on any reply offered a tool.
 */
const startOrderedSteps = (
  lab: string,
  heard: readonly string[],
  input: Readonly<{ steps: readonly object[]; wantsToStopDescription?: string }>,
  decisionModel: DecisionModelSettings,
) =>
  Effect.gen(function* () {
    const attemptId = crypto.randomUUID();

    const started = yield* postJson(`${lab}/_api/runtime/runs`, {
      attemptId,
      profile: "ws-media-v1",
      connection: { exchangeId: attemptId },
      selection: {
        conversation: { id: "ordered-steps", version: 1 },
        execution: { id: "cascade", version: 1 },
      },
      agentInput: {
        contract: "ordered-steps-input/v1",
        instructions: `<shared instructions> [stand-in:turns=${heard.join("|")}] ${finishMarker}`,
        durationMs: 60_000,
        farewell: "Thank you, goodbye.",
        stepCompleteDescription: "<step complete>",
        ...input,
      },
      executionSettings: { ...cascadeSettings, decisionModel },
      language: "en",
    });

    return { started, runId: started.headers.get("X-Lab-Run-Id") ?? "" };
  });

/** Runs an ordered-steps Run to its end, attached and ready as the page is: what Lab and Runtime kept. */
const converse = (
  urls: Readonly<{ lab: string; runtime: string }>,
  heard: readonly string[],
  input: Parameters<typeof startOrderedSteps>[2],
  decisionModel: DecisionModelSettings = cerebrasDecisionModel,
) =>
  Effect.gen(function* () {
    const { lab, runtime } = urls;
    const { started, runId } = yield* startOrderedSteps(lab, heard, input, decisionModel);

    expect(started.status).toBe(200);
    const page = yield* attachMedia(lab, runId, yield* attachmentTokenOf(started));
    yield* postJson(`${lab}/_api/runtime/runs/${runId}/media-ready`, { runId });
    yield* until(
      labRun(lab, runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
      "40 seconds",
    );
    const detail = yield* labDetail(lab, runId);
    const kept = yield* records(runtime, runId);

    return {
      page,
      detail,
      kept,
      decisions: kept.flatMap(({ kind, payload }) =>
        kind === "conversation.decision" ? [payload] : [],
      ),
    };
  });

/** The decision model's usage in Lab's result, and whether the whole account is complete. */
const decisionUsageOf = (detail: typeof LabRunDetail.Type) => {
  const usage =
    detail.terminalResult !== undefined && "runtimeUsage" in detail.terminalResult
      ? detail.terminalResult.runtimeUsage
      : null;

  return {
    completeness: usage?.completeness,
    decisionModel: usage?.observations.filter(
      ({ componentRole }) => componentRole === "decision_model",
    ),
  };
};

/** Each transcript turn's role, step and words. */
const turnsOf = (detail: typeof LabRunDetail.Type) =>
  detail.transcript.turns.map((turn) => [turn.role, "step" in turn ? turn.step : null, turn.text]);

test(
  "an ordered-steps Run on Cascade's stand-in goes through its steps, on its rules and its decision model's answers, offers no reply a tool, and logs each turn's decision and the decision model's tokens",
  Effect.gen(function* () {
    const { page, detail, kept, decisions } = yield* converse(
      yield* urls,
      ["A first answer.", "Not finished yet.", "Now I am done.", "A last answer."],
      {
        steps: [
          { id: "intro", instructions: "<intro>" },
          { id: "details", instructions: "<details>", maxTurns: 3 },
          { id: "wrap", instructions: "<wrap>" },
        ],
      },
    );

    // The last step at its turn limit finishes with the farewell: no reply called `finish`, which
    // the stand-in's model would on any reply offered it.
    expect(detail.terminalResult).toMatchObject({
      outcome: "completed",
      reason: "agent_requested_end",
    });
    expect(kept.filter(({ kind }) => kind === "runtime.tool_call_handled")).toEqual([]);
    expect(decisions).toEqual([
      { step: "intro", turn: 1, source: "deterministic", outcome: "advance" },
      {
        step: "details",
        turn: 1,
        source: "observation",
        observations: { stepComplete: { value: false } },
        outcome: "stay",
      },
      {
        step: "details",
        turn: 2,
        source: "observation",
        observations: { stepComplete: { value: true } },
        outcome: "advance",
      },
      { step: "wrap", turn: 1, source: "deterministic", outcome: "finish" },
    ]);
    // Each step's prompt, each answer under its step, and the farewell.
    expect(turnsOf(detail)).toEqual([
      ["conversationAgent", "intro", "Hello from the Cascade stand-in."],
      ["participant", "intro", "A first answer."],
      ["conversationAgent", "details", "Thank you for your answer."],
      ["participant", "details", "Not finished yet."],
      ["conversationAgent", "details", "Thank you for your answer."],
      ["participant", "details", "Now I am done."],
      ["conversationAgent", "wrap", "Thank you for your answer."],
      ["participant", "wrap", "A last answer."],
      ["conversationAgent", "closing", "Thank you, goodbye."],
    ]);
    expect(controls(page).at(-1)).toBe("media.ending");

    // Two observations, each one's tokens on Cerebras's decision model, and every usage settled:
    // each was sent the details step's conversation alone, its prompt and answer (20 tokens), then
    // its two prompts and answers (40 tokens), and nothing of the intro step.
    expect(decisionUsageOf(detail)).toEqual({
      completeness: "complete",
      decisionModel: [
        {
          componentRole: "decision_model",
          provider: "cerebras",
          model: "qwen-3.8-27b",
          measure: "input_text",
          unit: "token",
          quantity: 60,
        },
        {
          componentRole: "decision_model",
          provider: "cerebras",
          model: "qwen-3.8-27b",
          measure: "output_text",
          unit: "token",
          quantity: 8,
        },
      ],
    });
    expect(kept.find(({ kind }) => kind === "cascade.session_opened")?.payload).toEqual({
      speechInput: "soniox/stt-rt-v6",
      languageModel: "cerebras/qwen-3.8-27b",
      reasoningEffort: "low",
      decisionModel: "cerebras/qwen-3.8-27b",
      speechOutput: "soniox/tts-rt-v2",
      voice: "Manon",
      language: "en",
    });
    expect(detail.executionModel).toBe(
      "soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · cerebras/qwen-3.8-27b · soniox/tts-rt-v2",
    );
  }),
  60_000,
);

test(
  "an ordered-steps Run on Cascade's stand-in stops early when the participant asks to, on TypeSafe's Jev's answer at its threshold, logs each probability of true and Jev's tokens, and closes with its farewell",
  Effect.gen(function* () {
    const { detail, kept, decisions } = yield* converse(
      yield* urls,
      ["Please stop the interview now."],
      {
        wantsToStopDescription: "<wants to stop>",
        steps: [
          { id: "questions", instructions: "<questions>", maxTurns: "unbounded" },
          { id: "never", instructions: "<never reached>" },
        ],
      },
      typesafeDecisionModel,
    );

    expect(detail.terminalResult).toMatchObject({
      outcome: "completed",
      reason: "agent_requested_end",
    });
    // Jev's probabilities of true, 0.125 and 0.875, logged beside the values its threshold made of
    // them, the false one's too.
    expect(decisions).toEqual([
      {
        step: "questions",
        turn: 1,
        source: "observation",
        observations: {
          stepComplete: { value: false, probability: 0.125 },
          wantsToStop: { value: true, probability: 0.875 },
        },
        outcome: "finish",
      },
    ]);
    expect(turnsOf(detail)).toEqual([
      ["conversationAgent", "questions", "Hello from the Cascade stand-in."],
      ["participant", "questions", "Please stop the interview now."],
      ["conversationAgent", "closing", "Thank you, goodbye."],
    ]);
    // One observation, its tokens on TypeSafe's Jev, and every usage settled.
    expect(decisionUsageOf(detail)).toEqual({
      completeness: "complete",
      decisionModel: [
        {
          componentRole: "decision_model",
          provider: "typesafe",
          model: "jev-latest",
          measure: "input_text",
          unit: "token",
          quantity: 20,
        },
        {
          componentRole: "decision_model",
          provider: "typesafe",
          model: "jev-latest",
          measure: "output_text",
          unit: "token",
          quantity: 4,
        },
      ],
    });
    expect(kept.find(({ kind }) => kind === "cascade.session_opened")?.payload).toMatchObject({
      decisionModel: "typesafe/jev-latest",
    });
    expect(detail.executionModel).toBe(
      "soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · typesafe/jev-latest · soniox/tts-rt-v2",
    );
  }),
  60_000,
);

test(
  "an ordered-steps Run on Cascade's stand-in whose decision model never answers fails at the Run's own 3 s wait for the observation, which names its cause, and its usage stays incomplete",
  Effect.gen(function* () {
    const { detail, kept, decisions } = yield* converse(yield* urls, ["Silent for now."], {
      steps: [{ id: "questions", instructions: "<questions>", maxTurns: 3 }],
    });

    expect(detail.terminalResult).toMatchObject({ reason: "runtime_failed" });
    // The Run's wait expired, which no clock of the decision model's own came before: the cause
    // the Run heard live is the wait's, and the driver never failed the observation itself.
    expect(
      kept.flatMap(({ kind, payload }) => (kind === "runtime.live_degraded" ? [payload] : [])),
    ).toMatchObject([{ source: "cascade_execution", errorText: "observation_timeout" }]);
    expect(kept.filter(({ kind }) => kind === "cascade.provider_lost")).toEqual([]);
    expect(decisions).toEqual([]);
    expect(turnsOf(detail)).toEqual([
      ["conversationAgent", "questions", "Hello from the Cascade stand-in."],
      ["participant", "questions", "Silent for now."],
    ]);
    // The release stopped the observation, its usage unknown: no decision-model token, and the
    // account incomplete.
    expect(decisionUsageOf(detail)).toEqual({ completeness: "incomplete", decisionModel: [] });
  }),
  60_000,
);
