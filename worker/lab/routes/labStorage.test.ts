import { Effect, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { providerLedInputBuilder } from "../../../src/apps/lab/data/conversationPresets.ts";
import { realtimeRecommendedSettings } from "../../providers/openaiRealtime/settings.ts";
import { fakeRuntime } from "../../runtime/testing/fakeRuntime.ts";
import { providerLedRealtimeSelection } from "../../shared/contracts/conversationSelection.ts";
import { RuntimeRefused } from "../../shared/contracts/runtime.ts";
import { createRuntimeTranscriptSnapshot } from "../../shared/runtimeTranscriptSnapshot.ts";
import type { StructuredLogSink } from "../../shared/structuredLog.ts";
import { createTestLabD1Database, type TestD1DatabaseHandle } from "../../shared/testing/d1.ts";
import {
  createLabRun,
  persistLabRunTranscriptSnapshot,
  recordLabRunSettings,
} from "../persistence/labD1.ts";
import { runLab } from "../testing/labDatabase.ts";
import { labWorkerTestHarness, type TestLabEnvironment } from "../testing/labWorker.ts";

/** A made-up key of a real key's length. */
const fakeKey = (prefix: string) => `${prefix}${"fake-Key_0".repeat(4)}`;

/** What a person may write or say: words that hold a key's prefix, and even a whole key. */
const words = [
  "Run a task-based, risk-free interview about week_1.",
  "  Ask-me-anything, help-desk-style.\n",
  `An example key: ${fakeKey("sk-")}, ${fakeKey("ek_")} or ${fakeKey("csk-")}.`,
].join("\n");

const Prompt = Schema.Struct({ id: Schema.String, content: Schema.String });
const readPrompt = Schema.decodeUnknownSync(Prompt);
const readPrompts = Schema.decodeUnknownSync(Schema.NonEmptyArray(Prompt));

let database: TestD1DatabaseHandle;

beforeEach(() => {
  database = createTestLabD1Database();
});

afterEach(() => {
  database.close();
});

/** Lab's answer to one call of its page, as the page reads it. */
async function call(path: string, method = "GET", body?: string, env: TestLabEnvironment = {}) {
  const init: RequestInit = { method };

  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = body;
  }

  const response = await labWorkerTestHarness.fetch(
    new Request(`https://lab.example.test/_api${path}`, init),
    { LAB_DB: database.d1, ...env },
  );

  return { status: response.status, body: await response.json() };
}

describe("Lab's answers of what a person wrote or said", () => {
  it("gives a prompt back as it was written, through its creation, a reload, a save of what was loaded and another reload", async () => {
    const name = "task-based week_1";
    const created = await call("/prompts", "POST", JSON.stringify({ name, content: words }));
    const prompt = { id: readPrompt(created.body).id, fileName: name, content: words };

    expect(created).toEqual({ status: 201, body: prompt });

    const loaded = await call("/prompts");

    expect(loaded).toEqual({ status: 200, body: [prompt] });

    // The page saves the text it loaded, with what the person added to it.
    const [{ id, content }] = readPrompts(loaded.body);
    const saved = { ...prompt, content: `${words}\nKeep it risk-free.` };

    expect(
      await call(
        `/prompts/${id}`,
        "PATCH",
        JSON.stringify({ content: `${content}\nKeep it risk-free.` }),
      ),
    ).toEqual({ status: 200, body: saved });
    expect(await call("/prompts")).toEqual({ status: 200, body: [saved] });
  });

  it("gives a Run's transcript back as it was said, and redacts a key from the rest of the same answer", async () => {
    const { runId, startedAt } = await runLab(database.d1, createLabRun());

    const transcript = {
      turns: [
        { role: "conversationAgent" as const, text: "Is your work task-based?" },
        { role: "participant" as const, text: words },
      ],
    };

    await runLab(
      database.d1,
      persistLabRunTranscriptSnapshot({
        runId,
        snapshot: await createRuntimeTranscriptSnapshot(1, transcript),
      }),
    );
    await runLab(
      database.d1,
      recordLabRunSettings({ runId, settingsSummary: { model: `model ${fakeKey("sk-")}` } }),
    );

    expect(await call(`/runs/${runId}`)).toEqual({
      status: 200,
      body: {
        runId,
        startedAt,
        transcriptTurnCount: 2,
        transcript,
        executionModel: "model sk-redacted",
      },
    });
  });

  it("gives a saved Start back as it was sent, and redacts a key from the log of Runtime's refusal of it", async () => {
    const attemptId = "5d0c9a52-6a0c-4a57-9f0e-2f6f7f1f3c11";
    const logged: Parameters<StructuredLogSink["error"]>[0][] = [];

    const start = {
      profile: "realtime-v1",
      selection: providerLedRealtimeSelection,
      agentInput: providerLedInputBuilder.build({ instructions: words, maxDurationMs: 300_000 }),
      executionSettings: realtimeRecommendedSettings,
      language: "en",
    };

    const refused = await call(
      "/runtime/runs",
      "POST",
      JSON.stringify({
        ...start,
        attemptId,
        connection: { exchangeId: "first", input: { sdp: "v=0" } },
      }),
      {
        LAB_STARTUP_DEADLINE: { arm: () => Effect.void, wake: () => Effect.void },
        RUNTIME_WORKER: fakeRuntime({
          startLabRun: () =>
            Effect.fail(
              new RuntimeRefused({
                status: 502,
                error: "provider_call_failed",
                detail: `Incorrect API key: ${fakeKey("sk-")}, ${fakeKey("csk-")}`,
              }),
            ),
        }).binding,
        log: { error: (entry) => void logged.push(entry) },
      },
    );

    expect(refused.status).toBe(502);
    expect(logged).toEqual([
      expect.objectContaining({
        event: "lab_setup_failed",
        reason: "provider_call_failed: Incorrect API key: sk-redacted, csk-redacted",
      }),
    ]);
    expect(await call(`/runs/lab_${attemptId}/start-request`)).toEqual({
      status: 200,
      body: start,
    });
  });
});
