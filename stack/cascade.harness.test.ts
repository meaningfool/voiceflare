// A Cascade Run over `ws-media-v1` on the harness's shared stage, which runs the stack as
// `alchemy dev` runs it (stack/harness.globalSetup.ts), on the stand-in at its providers' edge
// (stack/harness.setup.ts), which hears one built-in turn: Lab starts the Run with Cascade's
// settings, the page's media WebSocket reaches the Run through Lab, the opening's speech arrives as
// binary frames paced at real time between its control messages, the page's audio reaches the
// recognition, which hears the turn, the model, offered no tools for its opening, answers the turn
// and finishes, the farewell plays, the attachment is told how the media ends before it closes,
// and Lab records the result and the three parts' models. Each test judges what the page and Lab
// see and how Runtime opened the providers, never the order of Runtime's internal passes. A Run on each part's second provider, Gradium's speech and OpenAI's model, goes
// the same way. A Stop ends a live Run; settings Cascade does not take, and a voice that does not
// speak the Start's language, are refused before any Run; and a Run whose page never attaches
// fails at Lab's startup deadline. Ordered steps on Cascade, which the stand-in hears through a
// script of turns and whose decision model it answers from the participant's words, goes through
// its steps, deterministically and on its decision model's answers, with no tool offered to any
// reply, and stops early when the participant asks, each turn's decision logged and the decision
// model's tokens in Lab's result.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect } from "vitest";
import { request as httpRequest } from "node:http";
import { LabRunDetail } from "../worker/shared/contracts/labApi.ts";
import { attachmentProtocols } from "../worker/shared/contracts/runtimeConnection.ts";
import {
  attachMedia,
  attachmentTokenOf,
  labMediaUrl,
  upgradeAnswer,
  cascadeSettings,
  goLiveOnCascade,
  sharedStageUrls,
  test,
  jsonBody,
  labRun,
  postJson,
  request,
  runState,
  startCascadeRun,
  until,
  type Heard,
} from "./harness.ts";
import { harnessStartupBudgetMs } from "./harnessStartupBudget.ts";

const urls = sharedStageUrls;

/**
 * The stand-in's marker: its model calls `finish` with any reply offered it, so only its answer to
 * the one turn it hears can, the opening being offered no tools.
 */
const finishMarker = "[stand-in:finish]";

const Reply = Schema.Struct({
  acceptance: Schema.Literal("accepted"),
  reply: Schema.Struct({
    formats: Schema.Struct({
      input: Schema.Struct({ sampleRateHz: Schema.Finite }),
      output: Schema.Struct({ sampleRateHz: Schema.Finite }),
    }),
  }),
});

const Refusal = Schema.Struct({ error: Schema.String });

/** Runtime's records of a Run, each payload as JSON text. */
const Diagnostics = Schema.Struct({
  records: Schema.Array(Schema.Struct({ kind: Schema.String, payload: Schema.String })),
});

/** Runtime's records of the Run, by kind, each payload decoded as JSON. */
const records = (runtime: string, runId: string) =>
  Effect.gen(function* () {
    const read = yield* request(`${runtime}/_runtime/controllers/${runId}/diagnostics`);
    const { records: all } = yield* jsonBody(Diagnostics)(read.body);

    return yield* Effect.forEach(all, ({ kind, payload }) =>
      Effect.map(jsonBody(Schema.Json)(payload), (decoded) => ({ kind, payload: decoded })),
    );
  }).pipe(Effect.orDie);

/** The control messages' types, in order. */
const controls = (heard: Heard) =>
  heard.messages.flatMap(({ data }) =>
    typeof data === "string" ? [/"type":"([^"]+)"/u.exec(data)?.[1] ?? data] : [],
  );

/** When each of the first output's audio frames arrived, in ms, from the page's clock. */
const firstOutputFrames = (heard: Heard) => {
  const ended = heard.messages.findIndex(
    ({ data }) => typeof data === "string" && data.includes('"output.ended"'),
  );

  return heard.messages
    .slice(0, ended)
    .filter(({ data }) => typeof data === "number")
    .map(({ at }) => at);
};

test(
  "a Cascade Run on the stand-in goes live over ws-media-v1, paces its speech at real time, hears one turn, finishes with its farewell and leaves its result and models in Lab",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    const { started, runId } = yield* startCascadeRun(lab, `<agent instructions> ${finishMarker}`);

    expect(started.status).toBe(200);
    expect((yield* jsonBody(Reply)(started.body)).reply.formats).toEqual({
      input: { sampleRateHz: 16_000 },
      output: { sampleRateHz: 24_000 },
    });

    const heard = yield* attachMedia(lab, runId, yield* attachmentTokenOf(started));
    yield* postJson(`${lab}/_api/runtime/runs/${runId}/media-ready`, { runId });

    const stored = yield* until(
      labRun(lab, runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
      "40 seconds",
    );

    expect(stored?.terminalResult).toMatchObject({
      outcome: "completed",
      reason: "agent_requested_end",
    });
    expect((yield* runState(runtime, runId))?.completion?.endReason).toBe("agent_requested_end");
    // The opening, the answer that calls `finish` and the farewell, each started and ended; then
    // how the media ends.
    expect(controls(heard)).toEqual([
      "output.started",
      "output.ended",
      "output.started",
      "output.ended",
      "output.started",
      "output.ended",
      "media.ending",
    ]);
    expect(heard.messages.at(-1)?.data).toBe(
      JSON.stringify({ type: "media.ending", strategy: "graceful_agent_completion" }),
    );

    // The opening's second of speech came in 20 ms frames spread over its playing time, though the
    // stand-in synthesized it at once: the media session paced it at real time.
    const frames = firstOutputFrames(heard);
    expect(frames.length).toBe(50);
    expect((frames.at(-1) ?? 0) - (frames[0] ?? 0)).toBeGreaterThan(600);

    const kept = yield* records(runtime, runId);
    const opened = kept.find(({ kind }) => kind === "cascade.session_opened")?.payload;
    expect(opened).toEqual({
      speechInput: "soniox/stt-rt-v6",
      languageModel: "cerebras/qwen-3.8-27b",
      reasoningEffort: "low",
      speechOutput: "soniox/tts-rt-v2",
      voice: "Manon",
      language: "fr",
    });

    expect(stored?.executionModel).toBe(
      "soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · soniox/tts-rt-v2",
    );
    expect(stored).not.toHaveProperty("maxOutputTokens");
  }),
  60_000,
);

/** Cascade's settings on each part's second provider: Gradium's speech and OpenAI's model. */
const secondProviders = {
  speechInput: {
    provider: "gradium",
    model: "default",
    delayInFrames: 10,
    turnHorizon: 2,
    turnThreshold: 0.5,
    turnSteps: 3,
  },
  languageModel: { provider: "openai", model: "gpt-5.4-mini-2026-03-17", reasoningEffort: "low" },
  speechOutput: { provider: "gradium", model: "default", voice: "Manon" },
};

test(
  "a Cascade Run on Gradium and OpenAI Responses, on the stand-in, hears its turn, finishes with its farewell and leaves the three parts' models in Lab",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    const { started, runId } = yield* startCascadeRun(lab, `<agent instructions> ${finishMarker}`, {
      executionSettings: secondProviders,
      language: "fr",
    });

    expect(started.status).toBe(200);
    const heard = yield* attachMedia(lab, runId, yield* attachmentTokenOf(started));
    yield* postJson(`${lab}/_api/runtime/runs/${runId}/media-ready`, { runId });

    const stored = yield* until(
      labRun(lab, runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
      "40 seconds",
    );

    expect(stored?.terminalResult).toMatchObject({
      outcome: "completed",
      reason: "agent_requested_end",
    });
    expect(controls(heard).at(-1)).toBe("media.ending");
    expect(
      (yield* records(runtime, runId)).find(({ kind }) => kind === "cascade.session_opened")
        ?.payload,
    ).toEqual({
      speechInput: "gradium/default",
      languageModel: "openai/gpt-5.4-mini-2026-03-17",
      reasoningEffort: "low",
      speechOutput: "gradium/default",
      voice: "Manon",
      language: "fr",
    });
    expect(stored?.executionModel).toBe(
      "gradium/default · openai/gpt-5.4-mini-2026-03-17 · gradium/default",
    );
    expect(stored).not.toHaveProperty("maxOutputTokens");
  }),
  60_000,
);

test(
  "a live Cascade Run stops when the participant presses End, and Lab records its result",
  Effect.gen(function* () {
    const deployedUrls = yield* urls;
    const run = yield* goLiveOnCascade(deployedUrls);

    expect(run.phase).toBe("live");

    const stopped = yield* postJson(`${deployedUrls.lab}/_api/runtime/runs/${run.runId}/complete`, {
      endReason: "participant_stopped",
    });

    const stored = yield* until(
      labRun(deployedUrls.lab, run.runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
    );

    expect(stopped.status).toBe(202);
    expect(stored?.terminalResult).toMatchObject({
      outcome: "completed",
      reason: "participant_stopped",
    });
    expect(controls(run.heard).at(-1)).toBe("media.ending");
  }),
  60_000,
);

test(
  "a Cascade Start with settings Cascade does not take, or without each of them, in a language it does not support, or with a voice that does not speak it, is refused before any Run, with Runtime's code",
  Effect.gen(function* () {
    const { lab } = yield* urls;
    const { languageModel: _languageModel, ...withoutModel } = cascadeSettings;

    for (const [choices, error] of [
      [
        {
          executionSettings: {
            ...cascadeSettings,
            languageModel: { ...cascadeSettings.languageModel, reasoningEffort: "xhigh" },
          },
        },
        "invalid_execution_settings",
      ],
      [
        {
          executionSettings: {
            ...cascadeSettings,
            speechOutput: { ...cascadeSettings.speechOutput, voice: "Kore" },
          },
        },
        "invalid_execution_settings",
      ],
      [{ executionSettings: withoutModel }, "invalid_execution_settings"],
      [{}, "invalid_execution_settings"],
      [{ executionSettings: cascadeSettings, language: "de" }, "unsupported_language:de"],
      [{ executionSettings: cascadeSettings, language: "english" }, "invalid_language"],
      // Gradium's Manon speaks French, and Everly English.
      [{ executionSettings: secondProviders, language: "en" }, "unsupported_voice:Manon:en"],
      [
        {
          executionSettings: {
            ...secondProviders,
            speechOutput: { ...secondProviders.speechOutput, voice: "Everly" },
          },
          language: "fr",
        },
        "unsupported_voice:Everly:fr",
      ],
    ] as const) {
      const { started } = yield* startCascadeRun(lab, "<agent instructions>", {
        language: "en",
        ...choices,
      });

      expect(started.status).toBe(400);
      expect(yield* jsonBody(Refusal)(started.body)).toEqual({ error });
    }
  }),
  30_000,
);

test(
  "a Cascade Run whose page never attaches fails at Lab's startup deadline, whose required stop ends it in Runtime",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    const { started, runId } = yield* startCascadeRun(lab);

    expect(started.status).toBe(200);
    expect((yield* runState(runtime, runId))?.phase).toBe("starting");

    const ended = yield* until(
      runState(runtime, runId),
      (state) => state?.completion !== undefined,
      harnessStartupBudgetMs + 10_000,
    );

    const stored = yield* until(
      labRun(lab, runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
    );

    expect(ended?.completion?.endReason).toBe("runtime_failed");
    expect(stored?.terminalResult).toEqual({ outcome: "failed_to_start" });
  }),
  30_000,
);

/** A Run's media attachment at Runtime's own URL. */
const runtimeMediaUrl = (runtime: string, runId: string) =>
  `${runtime.replace(/^http/u, "ws")}/_runtime/controllers/${runId}/attachment`;

/** One of the stand-in's tokens changed in its last character: a wrong token of the right form. */
const changed = (token: string) => `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;

test(
  "a Run's media attaches only with its own token and an allowed origin, through Lab and at Runtime's own URL, and a refused attachment leaves it free for the right page",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    const first = yield* startCascadeRun(lab);
    const second = yield* startCascadeRun(lab);
    const token = yield* attachmentTokenOf(first.started);
    const otherToken = yield* attachmentTokenOf(second.started);
    const foreign = "https://page.example";

    const throughLab = (protocols: readonly string[], origin = lab) =>
      upgradeAnswer(labMediaUrl(lab, first.runId), protocols, origin);

    const atRuntime = (protocols: readonly string[], origin?: string) =>
      upgradeAnswer(runtimeMediaUrl(runtime, first.runId), protocols, origin);

    const refusals = [
      yield* throughLab(["ws-media-v1"]),
      yield* throughLab(attachmentProtocols(changed(token))),
      yield* throughLab(attachmentProtocols(otherToken)),
      yield* throughLab(attachmentProtocols(token), foreign),
      yield* atRuntime(["ws-media-v1"]),
      yield* atRuntime(attachmentProtocols(changed(token))),
      yield* atRuntime(attachmentProtocols(otherToken)),
      yield* atRuntime(attachmentProtocols(token), foreign),
      yield* atRuntime(attachmentProtocols(token), lab),
    ];

    expect(refusals.map(({ status }) => status)).toEqual(refusals.map(() => 403));

    // The right page still attaches through Lab, and the subprotocol selected is never the token.
    expect(yield* throughLab(attachmentProtocols(token))).toEqual({
      status: 101,
      protocol: "ws-media-v1",
    });
    // At Runtime's own URL, from no page, with its own token.
    expect(
      yield* upgradeAnswer(runtimeMediaUrl(runtime, second.runId), attachmentProtocols(otherToken)),
    ).toEqual({ status: 101, protocol: "ws-media-v1" });
  }),
  30_000,
);

/** Runtime's answer to a read of a Run's state at its own URL, with `headers` as given. */
const readAt = (runtime: string, runId: string, headers: Readonly<Record<string, string>>) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        const asked = httpRequest(
          `${runtime}/_runtime/controllers/${runId}`,
          { headers },
          (answered) => {
            answered.resume();
            resolve(answered.statusCode ?? 0);
          },
        );
        asked.once("error", reject);
        asked.end();
      }),
  );

test(
  "the local Runtime refuses a read of a Run whose Host is not loopback, or which carries an Origin, and answers the stack's test tools",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    const { runId } = yield* startCascadeRun(lab);
    const port = new URL(runtime).port;

    expect([
      yield* readAt(runtime, runId, { Host: `runtime.example:${port}` }),
      yield* readAt(runtime, runId, { Origin: lab }),
      yield* readAt(runtime, runId, { Origin: "https://page.example" }),
      yield* readAt(runtime, runId, {}),
    ]).toEqual([403, 403, 403, 200]);
  }),
);

/** Lab's whole record of a Run, its transcript and Runtime's result among it. */
const labDetail = (lab: string, runId: string) =>
  Effect.flatMap(request(`${lab}/_api/runs/${runId}`), (answer) =>
    jsonBody(LabRunDetail)(answer.body),
  ).pipe(Effect.orDie);

/**
 * Starts an ordered-steps Run on Cascade through Lab over `ws-media-v1`, with Cascade's settings
 * and Cerebras's decision model, in English, with the stand-in's script of the turns it hears in
 * its shared instructions, and a `finish` marker that would end the Run on any reply offered a
 * tool.
 */
const startOrderedSteps = (
  lab: string,
  heard: readonly string[],
  input: Readonly<{ steps: readonly object[]; wantsToStopDescription?: string }>,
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
      executionSettings: {
        ...cascadeSettings,
        decisionModel: { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "none" },
      },
      language: "en",
    });

    return { started, runId: started.headers.get("X-Lab-Run-Id") ?? "" };
  });

/** Runs an ordered-steps Run to its end, attached and ready as the page is: what Lab and Runtime kept. */
const converse = (
  urls: Readonly<{ lab: string; runtime: string }>,
  heard: readonly string[],
  input: Parameters<typeof startOrderedSteps>[2],
) =>
  Effect.gen(function* () {
    const { lab, runtime } = urls;
    const { started, runId } = yield* startOrderedSteps(lab, heard, input);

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

    // Two observations, each one's tokens on Cerebras's decision model, and every usage settled.
    const usage =
      detail.terminalResult !== undefined && "runtimeUsage" in detail.terminalResult
        ? detail.terminalResult.runtimeUsage
        : null;
    expect({
      completeness: usage?.completeness,
      decisionModel: usage?.observations.filter(
        ({ componentRole }) => componentRole === "decision_model",
      ),
    }).toEqual({
      completeness: "complete",
      decisionModel: [
        {
          componentRole: "decision_model",
          provider: "cerebras",
          model: "qwen-3.8-27b",
          measure: "input_text",
          unit: "token",
          quantity: 40,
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
  "an ordered-steps Run on Cascade's stand-in stops early when the participant asks to, on its decision model's answer, and closes with its farewell",
  Effect.gen(function* () {
    const { detail, decisions } = yield* converse(yield* urls, ["Please stop the interview now."], {
      wantsToStopDescription: "<wants to stop>",
      steps: [
        { id: "questions", instructions: "<questions>", maxTurns: "unbounded" },
        { id: "never", instructions: "<never reached>" },
      ],
    });

    expect(detail.terminalResult).toMatchObject({
      outcome: "completed",
      reason: "agent_requested_end",
    });
    expect(decisions).toEqual([
      {
        step: "questions",
        turn: 1,
        source: "observation",
        observations: { stepComplete: { value: false }, wantsToStop: { value: true } },
        outcome: "finish",
      },
    ]);
    expect(turnsOf(detail)).toEqual([
      ["conversationAgent", "questions", "Hello from the Cascade stand-in."],
      ["participant", "questions", "Please stop the interview now."],
      ["conversationAgent", "closing", "Thank you, goodbye."],
    ]);
  }),
  60_000,
);
