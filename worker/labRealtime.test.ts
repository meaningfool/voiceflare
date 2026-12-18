import { Data, Effect } from "effect";
import { providerLedRealtimeSelection } from "./shared/contracts/conversationSelection.ts";
import { runLab } from "./lab/testing/labDatabase.ts";
import { providerLedInputBuilder } from "../src/apps/lab/data/conversationPresets.ts";
import { defaultFinishToolDescription } from "../src/apps/lab/content/presets.ts";
import { getLabStartupState } from "./lab/persistence/labStartup.ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { labReadiness, labWorkerTestHarness as labWorker } from "./lab/testing/labWorker.ts";
import { fakeRuntime } from "./runtime/testing/fakeRuntime.ts";
import { overTheBridge } from "./runtime/testing/rpcBridge.ts";
import { createLabRun, getLabRun, listLabRuns } from "./lab/persistence/labD1.ts";
import { heldClock } from "./providers/openaiRealtime/testing/heldClock.ts";
import {
  prepareRealtimeSettings,
  summarizePreparedModelSession,
} from "./providers/openaiRealtime/preparedModelSession.ts";
import { realtimeRecommendedSettings } from "./providers/openaiRealtime/settings.ts";
import { createTestLabD1Database } from "./shared/testing/d1.ts";
import { RuntimeRefused, type RuntimeBinding } from "./shared/contracts/runtime.ts";
import type { RuntimeStartRequest } from "./shared/contracts/runtimeStart.ts";
import type { StructuredLogSink } from "./shared/structuredLog.ts";

/** The input the Lab page builds from its form (`providerLedInputBuilder`). */
const labInput = (
  instructions: string,
  finishToolDescription?: string,
  maxDurationMs = 300_000,
  maximumClosingDurationMs?: number,
  farewell?: string,
) =>
  providerLedInputBuilder.build({
    instructions,
    finishToolDescription,
    maxDurationMs,
    maximumClosingDurationMs,
    farewell,
  });

type LabStartFixture = {
  profile: string;
  connection: { exchangeId: string; input: { token: string } };
  selection: typeof providerLedRealtimeSelection;
  agentInput: ReturnType<typeof labInput>;
  executionSettings: typeof realtimeRecommendedSettings;
  language: string;
};

/** Realtime's settings and the language, which the Lab page sends with every Start. */
const realtimeChoices = { executionSettings: realtimeRecommendedSettings, language: "en" } as const;

const startupDeadline = {
  getByName: (_name: string) => ({
    arm: async (_runId: string, _expiresAt: number) => {},
    wake: async (_runId: string) => {},
  }),
};

const labUrl = "http://localhost:8795";

const rawExecution = (instructions = "Lab prompt") => ({
  agentInput: labInput(instructions),
});

afterEach(() => {
  vi.useRealTimers();
});

/** Lab's structured log, where it logs each Start it could not set up, kept for the test. */
function captureLabLogs() {
  const logged: Parameters<StructuredLogSink["error"]>[0][] = [];
  const sink: StructuredLogSink = { error: (entry) => void logged.push(entry) };

  return {
    /** The log a test gives Lab's environment. */
    sink,
    /** The setup failures Lab logged. */
    setupFailures: () => logged.filter((entry) => entry.event === "lab_setup_failed"),
  };
}

/**
 * A call over a binding whose Worker is not running locally: the binding fails it naming that
 * Worker, and Runtime never answers.
 */
const notRunning = () => Effect.die(new Error('Worker "voiceflare-runtime" not found'));

/** Lab's answer to a Start whose body is `text`, at its real route, and whether Runtime or D1 was touched. */
async function startAtRoute(text: string, contentType = "application/json") {
  const database = createTestLabD1Database();
  const runtime = fakeRuntime();

  try {
    const response = await labWorker.fetch(
      new Request(`${labUrl}/_api/runtime/runs`, {
        method: "POST",
        headers: { "Content-Type": contentType },
        body: text,
      }),
      {
        LAB_STARTUP_DEADLINE: startupDeadline,
        LAB_DB: database.d1,
        RUNTIME_WORKER: runtime.binding,
      },
    );

    return {
      status: response.status,
      body: await response.text(),
      asked: runtime.calls.length,
      runs: (await runLab(database.d1, listLabRuns())).length,
    };
  } finally {
    database.close();
  }
}

describe("Lab connection start boundary", () => {
  const valid = {
    profile: "realtime-v1",
    connection: { exchangeId: "first", input: { token: "opaque" } },
    selection: providerLedRealtimeSelection,
    agentInput: labInput("Ask why"),
    ...realtimeChoices,
  };

  const refusal = {
    status: 400,
    body: '{\n  "error": "invalid_run_start_request"\n}',
    asked: 0,
    runs: 0,
  };

  it.each([
    { ...valid, attemptId: 42 },
    { ...valid, attemptId: "not-a-uuid" },
    { ...valid, profile: undefined },
    { ...valid, profile: 42 },
    { ...valid, profile: "   " },
    { ...valid, selection: undefined },
    { ...valid, agentInput: undefined },
    { ...valid, connection: undefined },
    { ...valid, connection: { input: { token: "opaque" } } },
    { ...valid, connection: { exchangeId: 42 } },
    { ...valid, startupExpiresAt: 123 },
    { ...valid, execution: { kind: "configured_interview", agentInput: {} } },
    { ...valid, extra: true },
    { ...valid, connection: { exchangeId: "first", extra: true } },
  ])("refuses missing, mistyped, malformed or unowned fields at the real route", async (value) => {
    await expect(startAtRoute(JSON.stringify(value))).resolves.toEqual(refusal);
  });

  it.each([
    { body: "v=0", contentType: "application/sdp" },
    { body: "{", contentType: "application/json" },
    // A real JSON body that names another content type is refused all the same.
    { body: JSON.stringify(valid), contentType: "text/plain" },
    { body: JSON.stringify(valid), contentType: "text/plain;charset=application/json" },
  ])(
    "refuses non-JSON or malformed JSON Start bodies at the real route: $contentType",
    async ({ body, contentType }) => {
      await expect(startAtRoute(body, contentType)).resolves.toEqual(refusal);
    },
  );

  // The body is JSON text, whose objects hold only their own fields: a field named `__proto__` is
  // one more field, not a prototype that could supply a required one.
  it.each(["profile", "selection", "agentInput", "connection"] as const)(
    "refuses a required %s named only under __proto__ at the real route",
    async (field) => {
      const ownFields = { ...valid };
      Reflect.deleteProperty(ownFields, field);

      const text = JSON.stringify(ownFields).replace(
        "{",
        `{"__proto__":${JSON.stringify({ [field]: valid[field] })},`,
      );

      await expect(startAtRoute(text)).resolves.toEqual(refusal);
    },
  );

  it("refuses an exchange identity named only under __proto__ at the real route", async () => {
    const text = JSON.stringify({ ...valid, connection: { input: { token: "opaque" } } }).replace(
      '"connection":{',
      '"connection":{"__proto__":{"exchangeId":"first"},',
    );

    await expect(startAtRoute(text)).resolves.toEqual(refusal);
  });
});

describe("Lab Worker routes", () => {
  it("dispatches the exact provider-led configuration, farewell included, through the full Lab Start route", async () => {
    const database = createTestLabD1Database();
    const dispatched: unknown[] = [];

    const accepted = labInput(
      "Lab instructions",
      "Lab finish description",
      180_000,
      45_000,
      "Thank you. Goodbye.",
    );

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            attemptId: "93e17b77-97aa-4ae3-a0b3-c6fa19ae7a1c",
            profile: "realtime-v1",
            connection: { exchangeId: "farewell-start", input: { sdp: "controlled-offer" } },
            selection: providerLedRealtimeSelection,
            agentInput: accepted,
            executionSettings: {
              model: "gpt-realtime-2",
              reasoningEffort: "low",
              voice: "marin",
              speed: 1,
              inputNoiseReduction: "far_field",
              semanticVadEagerness: "medium",
              maxOutputTokens: 700,
              truncation: "auto",
            },
            interruption: "allowed",
            language: "fr",
          }),
        }),
        {
          LAB_DB: database.d1,
          LAB_STARTUP_DEADLINE: startupDeadline,
          RUNTIME_WORKER: fakeRuntime({
            startRun: (start) => {
              dispatched.push(start);

              return Effect.succeed({
                runId: "lab_93e17b77-97aa-4ae3-a0b3-c6fa19ae7a1c",
                exchangeId: "farewell-start",
                acceptance: "accepted",
                reply: { sdp: "controlled-answer" },
              });
            },
          }).binding,
        },
      );

      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 200,
        body: {
          runId: "lab_93e17b77-97aa-4ae3-a0b3-c6fa19ae7a1c",
          exchangeId: "farewell-start",
          acceptance: "accepted",
          reply: { sdp: "controlled-answer" },
        },
      });
      expect(response.headers.get("X-Lab-Run-Id")).toBe("lab_93e17b77-97aa-4ae3-a0b3-c6fa19ae7a1c");
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({
        selection: providerLedRealtimeSelection,
        execution: { agentInput: accepted },
        executionSettings: { model: "gpt-realtime-2", reasoningEffort: "low", voice: "marin" },
        interruption: "allowed",
        language: "fr",
      });

      const saved = await labWorker.fetch(
        new Request(`${labUrl}/_api/runs/lab_93e17b77-97aa-4ae3-a0b3-c6fa19ae7a1c/start-request`),
        { LAB_DB: database.d1 },
      );

      // Verification evidence reads the admitted inputs back without the offer or attempt.
      expect({ status: saved.status, body: await saved.json() }).toEqual({
        status: 200,
        body: {
          profile: "realtime-v1",
          selection: providerLedRealtimeSelection,
          agentInput: accepted,
          executionSettings: {
            model: "gpt-realtime-2",
            reasoningEffort: "low",
            voice: "marin",
            speed: 1,
            inputNoiseReduction: "far_field",
            semanticVadEagerness: "medium",
            maxOutputTokens: 700,
            truncation: "auto",
          },
          interruption: "allowed",
          language: "fr",
        },
      });
    } finally {
      database.close();
    }
  });
  it("retries the original Lab Start without replacing its experiment, offer or deadline", async () => {
    const database = createTestLabD1Database();
    const runtimeStarts: unknown[] = [];

    const runtime = fakeRuntime({
      startRun: (start) => {
        runtimeStarts.push(start);

        return Effect.succeed({
          runId: "lab_2e949a49-15d5-49c3-8d82-5e7fc0f71fb5",
          exchangeId: "retained",
          acceptance: "accepted",
        });
      },
    });

    const input = {
      attemptId: "2e949a49-15d5-49c3-8d82-5e7fc0f71fb5",
      profile: "realtime-v1",
      connection: { exchangeId: "retained", input: { sdp: "original-offer" } },
      selection: providerLedRealtimeSelection,
      agentInput: labInput("Lab prompt"),
      ...realtimeChoices,
    };

    const start = (body: typeof input) =>
      labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        {
          LAB_DB: database.d1,
          LAB_STARTUP_DEADLINE: startupDeadline,
          RUNTIME_WORKER: runtime.binding,
        },
      );

    try {
      const first = await start(input);
      const second = await start(input);
      expect(first.headers.get("X-Lab-Run-Id")).toBe("lab_2e949a49-15d5-49c3-8d82-5e7fc0f71fb5");
      expect(second.headers.get("X-Lab-Run-Started-At")).toBe(
        first.headers.get("X-Lab-Run-Started-At"),
      );
      expect(runtimeStarts).toHaveLength(2);
      expect(runtimeStarts[1]).toEqual(runtimeStarts[0]);
      await expect(runLab(database.d1, listLabRuns())).resolves.toHaveLength(1);

      const conflict = await start({
        ...input,
        connection: { ...input.connection, input: { sdp: "replacement-offer" } },
      });

      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ error: "lab_start_attempt_conflict" });
      expect(runtimeStarts).toHaveLength(2);
      await database.d1
        .prepare("UPDATE lab_runs SET startup_expires_at = 0 WHERE run_id = ?")
        .bind("lab_" + input.attemptId)
        .run();
      const expired = await start(input);
      expect(expired.status).toBe(409);
      expect(runtimeStarts).toHaveLength(2);
      await expect(runLab(database.d1, listLabRuns())).resolves.toHaveLength(1);
    } finally {
      database.close();
    }
  });

  it("keeps the first Start going live while the page sends it again, asking for no stop", async () => {
    const database = createTestLabD1Database();
    const runId = "lab_6f1d1a52-8c35-4c3e-9a51-1f1f4b7c2d10";
    const woken: string[] = [];
    let answerFirst = () => {};
    let firstArrived = () => {};

    const arrived = new Promise<void>((resolve) => {
      firstArrived = resolve;
    });

    const firstAnswered = new Promise<void>((resolve) => {
      answerFirst = resolve;
    });

    let starts = 0;

    const runtime = fakeRuntime({
      startRun: () => {
        starts += 1;

        // Runtime holds the first Start while it starts the Run, and refuses its repeat as
        // Runtime does while that Start is in progress.
        if (starts > 1)
          return Effect.fail(
            new RuntimeRefused({
              status: 409,
              error: "runtime_controller_start_in_progress",
              acceptance: "accepted",
            }),
          );
        firstArrived();

        return Effect.promise(() => firstAnswered).pipe(
          Effect.as({ runId, exchangeId: "initial", acceptance: "accepted" as const }),
        );
      },
    });

    const env = {
      LAB_DB: database.d1,
      LAB_STARTUP_DEADLINE: {
        getByName: (_name: string) => ({
          arm: async (_runId: string, _expiresAt: number) => {},
          wake: async (woke: string) => void woken.push(woke),
        }),
      },
      RUNTIME_WORKER: runtime.binding,
    };

    const start = () =>
      labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            attemptId: runId.slice("lab_".length),
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Lab prompt"),
            ...realtimeChoices,
          }),
        }),
        env,
      );

    try {
      const first = start();
      await arrived;
      const repeated = await start();

      expect(repeated.status).toBe(409);
      expect(repeated.headers.get("X-Lab-Run-Id")).toBe(runId);
      await expect(runLab(database.d1, getLabStartupState(runId))).resolves.toMatchObject({
        status: "pending",
        stopRequired: false,
      });

      answerFirst();
      expect((await first).status).toBe(200);
      await labReadiness({ runId, liveAt: Date.now() }, env);

      await expect(runLab(database.d1, getLabStartupState(runId))).resolves.toMatchObject({
        status: "succeeded",
        stopRequired: false,
      });
      expect(await runLab(database.d1, getLabRun(runId))).not.toHaveProperty("endedAt");
      expect(woken).toEqual([runId]);
      expect(runtime.calls).not.toContain("stopFailedStart");
    } finally {
      database.close();
    }
  });

  it("wakes the startup deadline when Runtime refuses the page's repeated Start outright, recording no failure for the first", async () => {
    const database = createTestLabD1Database();
    const runId = "lab_0b7e4c2a-3f61-4d8e-b5a9-7c2e1d4f6a83";
    const woken: string[] = [];
    let releaseFirst = () => {};
    let firstArrived = () => {};

    const arrived = new Promise<void>((resolve) => {
      firstArrived = resolve;
    });

    const released = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let starts = 0;

    const runtime = fakeRuntime({
      startRun: () => {
        starts += 1;

        // The repeat is refused for good, not as a Start in progress.
        if (starts > 1)
          return Effect.fail(
            new RuntimeRefused({
              status: 400,
              error: "invalid_conversation_input",
              acceptance: "not_accepted",
            }),
          );
        firstArrived();

        // The first Start gets no answer until the test is done with the repeat.
        return Effect.promise(() => released).pipe(
          Effect.andThen(
            Effect.fail(
              new RuntimeRefused({
                status: 400,
                error: "invalid_conversation_input",
                acceptance: "not_accepted",
              }),
            ),
          ),
        );
      },
    });

    const env = {
      LAB_DB: database.d1,
      LAB_STARTUP_DEADLINE: {
        getByName: (_name: string) => ({
          arm: async (_runId: string, _expiresAt: number) => {},
          wake: async (woke: string) => void woken.push(woke),
        }),
      },
      RUNTIME_WORKER: runtime.binding,
    };

    const start = () =>
      labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            attemptId: runId.slice("lab_".length),
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Lab prompt"),
            ...realtimeChoices,
          }),
        }),
        env,
      );

    try {
      const first = start();
      await arrived;
      const repeated = await start();

      expect(repeated.status).toBe(400);
      expect(woken).toEqual([runId]);
      await expect(runLab(database.d1, getLabStartupState(runId))).resolves.toMatchObject({
        status: "pending",
      });

      releaseFirst();
      expect((await first).status).toBe(400);
      await expect(runLab(database.d1, getLabStartupState(runId))).resolves.toMatchObject({
        status: "failed",
      });
    } finally {
      database.close();
    }
  });

  it("sends no Start once the page reports its setup failure during the Start", async () => {
    const database = createTestLabD1Database();
    const env = { LAB_DB: database.d1, LAB_STARTUP_DEADLINE: startupDeadline };
    const reports: number[] = [];

    const runtime = fakeRuntime({
      // The page's setup failure lands while Runtime checks the Start's input, which it accepts.
      checkConversationInput: () =>
        Effect.promise(async () => {
          const [run] = await runLab(database.d1, listLabRuns());

          const reported = await labWorker.fetch(
            new Request(`${labUrl}/_api/runs/${run?.runId ?? "missing"}/setup-failure`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ endedAt: (run?.startedAt ?? 0) + 1 }),
            }),
            env,
          );

          reports.push(reported.status);

          return null;
        }),
    });

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Lab prompt"),
            ...realtimeChoices,
          }),
        }),
        { ...env, RUNTIME_WORKER: runtime.binding },
      );

      expect(reports).toEqual([200]);
      expect(response.status).toBe(409);
      const runId = requireResponseHeader(response, "X-Lab-Run-Id");
      expect(runtime.calls).not.toContain("startRun");
      await expect(runLab(database.d1, getLabStartupState(runId))).resolves.toMatchObject({
        status: "failed",
        dispatchIntentAt: null,
        stopRequired: false,
      });
      await expect(runLab(database.d1, getLabRun(runId))).resolves.toMatchObject({
        outcome: "failed",
        endReason: "runtime_failed",
      });
    } finally {
      database.close();
    }
  });

  it("retains an explicit failed experiment when deadline arming fails before Runtime dispatch", async () => {
    const database = createTestLabD1Database();
    const runtime = fakeRuntime();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Lab prompt"),
            ...realtimeChoices,
          }),
        }),
        {
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
          LAB_STARTUP_DEADLINE: {
            getByName: (_name: string) => ({
              arm: async (_runId: string, _expiresAt: number) => {
                throw new Error("alarm_unavailable");
              },
              wake: async (_runId: string) => {},
            }),
          },
        },
      );

      expect(response.status).toBe(503);
      const runId = response.headers.get("X-Lab-Run-Id");
      expect(runId).toEqual(expect.any(String));
      await expect(
        runLab(database.d1, getLabStartupState(runId ?? "missing")),
      ).resolves.toMatchObject({
        status: "failed",
        stopRequired: false,
        dispatchIntentAt: null,
      });
      expect(runtime.calls).toEqual([]);
      await expect(runLab(database.d1, getLabRun(runId ?? "missing"))).resolves.toMatchObject({
        terminalResult: {
          outcome: "failed_to_start",
          runtimeUsage: { completeness: "complete", observations: [] },
        },
      });
    } finally {
      database.close();
    }
  });

  it("bounds a lost initial Runtime reply at the original expiry and retains the allocated identity", async () => {
    vi.useFakeTimers();
    const receivedAt = Date.now();
    vi.setSystemTime(receivedAt);
    const database = createTestLabD1Database();
    let observe = () => {};

    const observed = new Promise<void>((resolve) => {
      observe = resolve;
    });

    const received: string[] = [];

    const pending = labWorker.fetch(
      new Request(`${labUrl}/_api/runtime/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profile: "realtime-v1",
          connection: { exchangeId: "initial", input: { sdp: "v=0" } },
          selection: providerLedRealtimeSelection,
          agentInput: labInput("Lab prompt"),
          ...realtimeChoices,
        }),
      }),
      {
        LAB_DB: database.d1,
        LAB_STARTUP_DEADLINE: startupDeadline,
        RUNTIME_WORKER: fakeRuntime({
          // Runtime's reply is lost: the Start never answers.
          startRun: (start) => {
            observe();
            received.push(start.runId);

            return Effect.never;
          },
        }).binding,
      },
    );

    try {
      await observed;
      await vi.advanceTimersByTimeAsync(30_000);
      const response = await pending;
      expect(response.status).toBe(503);
      const runId = requireResponseHeader(response, "X-Lab-Run-Id");
      expect(received).toEqual([runId]);
      expect(await runLab(database.d1, getLabRun(runId))).toMatchObject({
        runId,
        startedAt: receivedAt,
      });
      expect(await runLab(database.d1, getLabRun(runId))).not.toHaveProperty("terminalResult");
    } finally {
      database.close();
    }
  });

  it("relays non-SDP connection input and opaque output while each initial start creates a Lab run", async () => {
    const database = createTestLabD1Database();
    const received: unknown[] = [];

    const runtime = fakeRuntime({
      startRun: (start) => {
        received.push(start);

        return Effect.succeed({
          runId: start.runId,
          exchangeId: "exchange_1",
          acceptance: "accepted",
          reply: { token: "browser-only" },
          diagnostics: { native: [1, 2] },
        });
      },
    });

    try {
      const runIds: string[] = [];

      for (let attempt = 0; attempt < 2; attempt++) {
        const body: LabStartFixture = {
          profile: "test-connection",
          connection: { exchangeId: "exchange_1", input: { token: "opaque" } },
          selection: providerLedRealtimeSelection,
          agentInput: labInput("Lab instructions"),
          ...realtimeChoices,
        };

        if (attempt === 1) body.agentInput = labInput("Lab instructions", "  Lab closing policy  ");

        const response = await labWorker.fetch(
          new Request(`${labUrl}/_api/runtime/runs`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
          {
            LAB_STARTUP_DEADLINE: startupDeadline,
            LAB_DB: database.d1,
            RUNTIME_WORKER: runtime.binding,
          },
        );

        const runId = requireResponseHeader(response, "X-Lab-Run-Id");
        runIds.push(runId);
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
          runId,
          exchangeId: "exchange_1",
          acceptance: "accepted",
          reply: { token: "browser-only" },
          diagnostics: { native: [1, 2] },
        });
      }

      expect(runIds[0]).not.toBe(runIds[1]);

      for (const [index, runId] of runIds.entries()) {
        expect(received[index]).toMatchObject({
          runId,
          profile: "test-connection",
          connection: { exchangeId: "exchange_1", input: { token: "opaque" } },
          execution: {
            agentInput: {
              contract: "provider-led-input/v1",
              instructions: "Lab instructions",
              durationMs: 300_000,
            },
          },
        });
      }

      expect(received[1]).toMatchObject({
        execution: {
          agentInput: { finishToolDescription: "  Lab closing policy  " },
        },
      });
      expect(received[0]).toHaveProperty(
        "execution.agentInput.finishToolDescription",
        defaultFinishToolDescription,
      );
      expect(await runLab(database.d1, listLabRuns())).toHaveLength(2);
    } finally {
      database.close();
    }
  });

  it("relays a successive exchange only for an existing Lab run without another admission", async () => {
    const database = createTestLabD1Database();
    const created = await runLab(database.d1, createLabRun());

    const exchanges: unknown[] = [];

    const runtime = fakeRuntime({
      continueConnection: (runId, connection) => {
        exchanges.push({ runId, connection });

        return Effect.succeed({
          runId: created.runId,
          exchangeId: "next",
          acceptance: "accepted",
          reply: { next: true },
        });
      },
    });

    /** Lab's answer to the exchange for `runId`: its status and body. */
    const exchange = async (runId: string) => {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs/${runId}/connection`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ exchangeId: "next", input: ["opaque", 2] }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
        },
      );

      return { status: response.status, body: await response.json() };
    };

    try {
      await expect(exchange(created.runId)).resolves.toEqual({
        status: 200,
        body: {
          runId: created.runId,
          exchangeId: "next",
          acceptance: "accepted",
          reply: { next: true },
        },
      });
      await expect(exchange("missing")).resolves.toEqual({
        status: 404,
        body: { error: "lab_run_not_found" },
      });
      expect(exchanges).toEqual([
        { runId: created.runId, connection: { exchangeId: "next", input: ["opaque", 2] } },
      ]);
      expect(await runLab(database.d1, listLabRuns())).toHaveLength(1);
    } finally {
      database.close();
    }
  });

  it("reports Lab health and which bindings it has", async () => {
    const database = createTestLabD1Database();
    const health = async (env: Parameters<typeof labWorker.fetch>[1]) => {
      const response = await labWorker.fetch(new Request(`${labUrl}/health`), env);

      return { status: response.status, body: await response.json() };
    };

    try {
      await expect(
        health({
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: fakeRuntime().binding,
        }),
      ).resolves.toEqual({
        status: 200,
        body: {
          ok: true,
          service: "lab",
          hasRuntimeWorkerBinding: true,
          hasLabDatabaseBinding: true,
        },
      });
      await expect(health({ LAB_DB: database.d1 })).resolves.toEqual({
        status: 200,
        body: {
          ok: true,
          service: "lab",
          hasRuntimeWorkerBinding: false,
          hasLabDatabaseBinding: true,
        },
      });
    } finally {
      database.close();
    }
  });

  it("answers the configured local origin's CORS preflight before route handling", async () => {
    const response = await labWorker.fetch(
      new Request(`${labUrl}/_api/runtime/runs`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:5173",
        },
      }),
      {
        ALLOWED_ORIGIN: "http://localhost:5173",
      },
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
    expect(response.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type");
  });

  // A Run is allocated only by its Start (`POST /_api/runtime/runs`): `/_api/runs` creates none.
  it("allocates no Lab Run outside a Start", async () => {
    const database = createTestLabD1Database();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }),
        { LAB_STARTUP_DEADLINE: startupDeadline, LAB_DB: database.d1 },
      );

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: "not_found" });
      await expect(runLab(database.d1, listLabRuns())).resolves.toEqual([]);
    } finally {
      database.close();
    }
  });

  it("persists Lab Run setup failures through Lab D1 routes", async () => {
    const database = createTestLabD1Database();

    try {
      const { runId: createdRunId } = await runLab(database.d1, createLabRun());

      const invalidSetupFailureResponse = await labWorker.fetch(
        new Request(`${labUrl}/_api/runs/${createdRunId}/setup-failure`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ endedAt: "invalid" }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
        },
      );

      const setupFailureResponse = await labWorker.fetch(
        new Request(`${labUrl}/_api/runs/${createdRunId}/setup-failure`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            endedAt: 1_700_000_030_000,
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
        },
      );

      const detailResponse = await labWorker.fetch(
        new Request(`${labUrl}/_api/runs/${createdRunId}`),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
        },
      );

      const listResponse = await labWorker.fetch(new Request(`${labUrl}/_api/runs`), {
        LAB_STARTUP_DEADLINE: startupDeadline,
        LAB_DB: database.d1,
      });

      const detailBody = await detailResponse.json();
      const listBody = await listResponse.json();

      expect(invalidSetupFailureResponse.status).toBe(400);
      await expect(invalidSetupFailureResponse.json()).resolves.toEqual({
        error: "invalid_lab_run_setup_failure_request",
      });
      expect(setupFailureResponse.status).toBe(200);
      expect(detailBody).toMatchObject({
        runId: createdRunId,
        endedAt: 1_700_000_030_000,
        outcome: "failed",
        endReason: "runtime_failed",
        transcriptTurnCount: 0,
        transcript: {
          turns: [],
        },
      });
      expect(listBody).toMatchObject([
        {
          runId: createdRunId,
          endedAt: 1_700_000_030_000,
          outcome: "failed",
          endReason: "runtime_failed",
          transcriptTurnCount: 0,
        },
      ]);
      expect(JSON.stringify(detailBody)).not.toContain("run.started");
    } finally {
      database.close();
    }
  });

  it("answers an unknown route not_found without calling Runtime", async () => {
    const database = createTestLabD1Database();
    const created = await runLab(database.d1, createLabRun());
    const runtime = fakeRuntime();

    try {
      for (const path of ["/_api/unknown", `/_api/runtime/runs/${created.runId}/unknown`]) {
        const response = await labWorker.fetch(
          new Request(`${labUrl}${path}`, { method: "POST" }),
          {
            LAB_STARTUP_DEADLINE: startupDeadline,
            LAB_DB: database.d1,
            RUNTIME_WORKER: runtime.binding,
          },
        );

        expect(response.status, path).toBe(404);
        await expect(response.json()).resolves.toEqual({ error: "not_found" });
      }

      expect(runtime.calls).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("proves Lab-to-Runtime wiring through a non-secret Runtime health check", async () => {
    // Runtime's own health.
    const runtime = fakeRuntime();

    const response = await labWorker.fetch(new Request(`${labUrl}/_api/runtime/health`), {
      RUNTIME_WORKER: runtime.binding,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      service: "runtime",
    });
    expect(runtime.calls).toEqual(["checkHealth"]);
  });

  it("reports a disconnected or missing Runtime Worker binding through Runtime health", async () => {
    const unavailable = (reason: string) => ({
      error: "runtime_worker_unavailable",
      reason,
      message: "Runtime Worker is not reachable through the RUNTIME_WORKER service binding.",
      recovery:
        "Start the Runtime Worker first, restart the Lab Worker, then check /_api/runtime/health.",
    });
    const disconnected = await labWorker.fetch(new Request(`${labUrl}/_api/runtime/health`), {
      RUNTIME_WORKER: fakeRuntime({ checkHealth: notRunning }).binding,
    });
    const missing = await labWorker.fetch(new Request(`${labUrl}/_api/runtime/health`), {});

    expect(disconnected.status).toBe(503);
    await expect(disconnected.json()).resolves.toEqual(unavailable("service_binding_unavailable"));
    expect(missing.status).toBe(503);
    await expect(missing.json()).resolves.toEqual(unavailable("missing_binding"));
  });

  it("delegates Realtime call creation to the Runtime Worker service binding", async () => {
    const database = createTestLabD1Database();

    const starts: RuntimeStartRequest[] = [];

    const chosen = { ...realtimeRecommendedSettings, reasoningEffort: "high" } as const;
    const settingsSummary = summarizePreparedModelSession(prepareRealtimeSettings(chosen, "fr"));

    const requestedSessionWithCap = { ...settingsSummary, maxOutputTokens: 700 };

    // Runtime's Start answer, whose diagnostics carry the settings its provider confirmed.
    const runtime = fakeRuntime({
      startRun: (start) => {
        starts.push(start);

        return Effect.succeed({
          runId: start.runId,
          exchangeId: "initial",
          acceptance: "accepted",
          reply: { sdp: "answer-sdp" },
          diagnostics: { settingsSummary: requestedSessionWithCap },
        });
      },
    });

    /** The Start Lab sent, with the run id and times it chose. */
    const expectedStart = ({ runId, createdAt }: RuntimeStartRequest) => ({
      runId,
      createdAt,
      startupExpiresAt: (createdAt ?? Number.NaN) + 30_000,
      selection: providerLedRealtimeSelection,
      profile: "realtime-v1",
      connection: { exchangeId: "initial", input: { sdp: "v=0" } },
      execution: rawExecution(),
      // The page's settings and language, as it sent them: Lab fills in none.
      executionSettings: chosen,
      language: "fr",
      diagnosticsContext: {
        surface: "lab",
        environment: "local",
        appResourceKind: "lab_run",
        appResourceId: runId,
      },
    });

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Lab prompt"),
            executionSettings: chosen,
            language: "fr",
            promptProvenance: {
              promptId: "sample-prompt",
              promptFileName: "sample-prompt.md",
              contentHash: "fnv1a64:1234",
            },
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
        },
      );

      expect(response.status).toBe(200);
      const runId = requireResponseHeader(response, "X-Lab-Run-Id");
      expect(runId).toMatch(/^lab_/);
      expect(Number(response.headers.get("X-Lab-Run-Started-At"))).toEqual(expect.any(Number));
      await expect(response.json()).resolves.toMatchObject({ reply: { sdp: "answer-sdp" } });
      expect(starts).toEqual(starts.map(expectedStart));
      expect(starts.map(({ runId: started }) => started)).toEqual([runId]);
      await expect(runLab(database.d1, getLabRun(runId))).resolves.toMatchObject({
        executionModel: "gpt-realtime-2.1",
        maxOutputTokens: 700,
      });
    } finally {
      database.close();
    }
  });

  it("rejects invalid Lab Realtime settings before starting a Runtime Run", async () => {
    const database = createTestLabD1Database();
    const runtime = fakeRuntime();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Ask why"),
            ...realtimeChoices,
            executionSettings: { ...realtimeRecommendedSettings, speed: 2 },
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
        },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "invalid_execution_settings" });
      expect(runtime.calls).toEqual(["checkConversationInput"]);
      const [run] = await runLab(database.d1, listLabRuns());

      if (run === undefined) throw new Error("missing_lab_run");
      expect(response.headers.get("X-Lab-Run-Id")).toBe(run.runId);
    } finally {
      database.close();
    }
  });

  // Lab fills in no setting and no language: a Start without them is refused as Runtime's Start
  // refuses it, before Runtime is asked.
  it.each([
    ["no settings", { language: "en" }, "invalid_execution_settings"],
    ["no language", { executionSettings: realtimeRecommendedSettings }, "invalid_language"],
    [
      "a word for a language",
      { executionSettings: realtimeRecommendedSettings, language: "english" },
      "invalid_language",
    ],
  ])("refuses a Start with %s before asking Runtime", async (_case, choices, error) => {
    const database = createTestLabD1Database();
    const runtime = fakeRuntime();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Ask why"),
            ...choices,
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
        },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error });
      expect(runtime.calls).toEqual([]);
    } finally {
      database.close();
    }
  });

  // Runtime's check decides which languages an execution supports, and Lab answers its refusal as
  // the input refusal it is, 400, not as Runtime unreachable.
  it("refuses a language Realtime does not support with Runtime's code, and no Runtime start", async () => {
    const database = createTestLabD1Database();
    const runtime = fakeRuntime();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Ask why"),
            ...realtimeChoices,
            language: "de-DE",
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
        },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "unsupported_language:de-DE" });
      expect(runtime.calls).toEqual(["checkConversationInput"]);
    } finally {
      database.close();
    }
  });

  // Each of the check's language refusals is an input refusal: Lab answers it 400, with Runtime's
  // code, a voice in a language its provider does not offer included.
  it.each(["unsupported_language:de", "unsupported_voice:Manon:en", "invalid_language"])(
    "relays Runtime's check refusing %s as a 400, and starts nothing",
    async (error) => {
      const database = createTestLabD1Database();
      const runtime = fakeRuntime({
        checkConversationInput: () => Effect.fail(new RuntimeRefused({ status: 400, error })),
      });

      try {
        const response = await labWorker.fetch(
          new Request(`${labUrl}/_api/runtime/runs`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              profile: "realtime-v1",
              connection: { exchangeId: "initial", input: { sdp: "v=0" } },
              selection: providerLedRealtimeSelection,
              agentInput: labInput("Ask why"),
              ...realtimeChoices,
            }),
          }),
          {
            LAB_STARTUP_DEADLINE: startupDeadline,
            LAB_DB: database.d1,
            RUNTIME_WORKER: runtime.binding,
          },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error });
        expect(runtime.calls).toEqual(["checkConversationInput"]);
      } finally {
        database.close();
      }
    },
  );

  // Runtime's catalog decides; Lab keeps the response it gave when it decoded input itself.
  it.each([
    {
      name: "a malformed input",
      selection: providerLedRealtimeSelection,
      agentInput: { instructions: "Lab prompt" },
      error: "The boundary schema rejected the input",
    },
    {
      name: "an unknown Conversation",
      selection: {
        conversation: { id: "unknown-interview", version: 1 },
        execution: { id: "realtime", version: 1 },
      },
      agentInput: labInput("Lab prompt"),
      error: "conversation_selection_unavailable",
    },
    {
      name: "an unknown execution",
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "unknown-execution", version: 1 },
      },
      agentInput: labInput("Lab prompt"),
      error: "conversation_selection_unavailable",
    },
  ])(
    "refuses $name with its previous response and no Runtime start",
    async ({ selection, agentInput, error }) => {
      const database = createTestLabD1Database();
      const runtime = fakeRuntime();
      const logs = captureLabLogs();

      try {
        const response = await labWorker.fetch(
          new Request(`${labUrl}/_api/runtime/runs`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              selection,
              profile: "realtime-v1",
              connection: { exchangeId: "initial", input: { sdp: "v=0" } },
              agentInput,
              ...realtimeChoices,
            }),
          }),
          {
            LAB_DB: database.d1,
            LAB_STARTUP_DEADLINE: startupDeadline,
            RUNTIME_WORKER: runtime.binding,
            log: logs.sink,
          },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error });
        expect(runtime.calls).toEqual(["checkConversationInput"]);
        const [run] = await runLab(database.d1, listLabRuns());

        if (run === undefined) throw new Error("missing_lab_run");
        // The refusal names the Run its Start allocated, as every answer after the allocation does.
        expect(response.headers.get("X-Lab-Run-Id")).toBe(run.runId);
        expect(response.headers.get("X-Lab-Run-Started-At")).toBe(String(run.startedAt));
        expect(logs.setupFailures()).toEqual([
          expect.objectContaining({
            runId: run.runId,
            failureKind: "provider_signaling",
            code: error,
            reason: error,
          }),
        ]);
      } finally {
        database.close();
      }
    },
  );

  // Runtime's Start answers a combination it lacks credentials for 503; Lab answers the same.
  it("refuses a combination Runtime cannot start as unavailable, naming the missing credential, with no Runtime start", async () => {
    const database = createTestLabD1Database();
    // A Runtime that holds no key.
    const runtime = fakeRuntime({}, { credentials: {} });
    const logs = captureLabLogs();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            selection: providerLedRealtimeSelection,
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            agentInput: labInput("Lab prompt"),
            ...realtimeChoices,
          }),
        }),
        {
          LAB_DB: database.d1,
          LAB_STARTUP_DEADLINE: startupDeadline,
          RUNTIME_WORKER: runtime.binding,
          log: logs.sink,
        },
      );

      const [run] = await runLab(database.d1, listLabRuns());

      if (run === undefined) throw new Error("missing_lab_run");
      expect(response.status).toBe(503);
      expect(response.headers.get("X-Lab-Run-Id")).toBe(run.runId);
      await expect(response.json()).resolves.toEqual({
        error: "missing_credentials:OPENAI_API_KEY",
      });
      expect(runtime.calls).toEqual(["checkConversationInput"]);
      expect(logs.setupFailures()).toEqual([
        expect.objectContaining({
          runId: run.runId,
          failureKind: "provider_signaling",
          code: "missing_credentials:OPENAI_API_KEY",
        }),
      ]);
    } finally {
      database.close();
    }
  });

  it("delegates run-level Runtime Controller close for a Lab Run", async () => {
    const database = createTestLabD1Database();

    const created = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

    const stops: unknown[] = [];

    const runtime = fakeRuntime({
      stopRun: (runId, stop) => {
        stops.push({ runId, stop });

        // The Stop's answer as the Run controller writes it, for a Run that ended.
        return Effect.succeed({
          accepted: false,
          ending: false,
          idempotent: true,
          conflict: false,
          state: { phase: "ended" },
          completion: { endReason: "participant_stopped" },
        });
      },
    });

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs/${encodeURIComponent(created.runId)}/complete`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ endReason: "participant_stopped" }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
        },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        accepted: false,
        ending: false,
        idempotent: true,
        conflict: false,
        state: { phase: "ended" },
        completion: { endReason: "participant_stopped" },
      });
      expect(stops).toEqual([
        {
          runId: created.runId,
          stop: { endReason: "participant_stopped", source: "browser_close" },
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("rejects an unknown end reason at the Lab boundary", async () => {
    const database = createTestLabD1Database();
    const created = await runLab(database.d1, createLabRun());
    const runtime = fakeRuntime();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs/${encodeURIComponent(created.runId)}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endReason: "future_reason" }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
        },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "invalid_end_reason" });
      expect(runtime.calls).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("forwards browser presence heartbeats to the Runtime Controller", async () => {
    const database = createTestLabD1Database();

    const created = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

    const reports: unknown[] = [];

    const runtime = fakeRuntime({
      reportPresence: (runId, mediaPresent) => {
        reports.push({ runId, mediaPresent });

        return Effect.succeed({ accepted: true, state: { phase: "live" } });
      },
    });

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/presence?runId=${created.runId}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            mediaPresent: false,
            now: 1_700_000_010_000,
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
        },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ accepted: true, state: { phase: "live" } });
      expect(reports).toEqual([{ runId: created.runId, mediaPresent: false }]);
    } finally {
      database.close();
    }
  });

  it("forwards media readiness for an existing Lab run and rejects invalid requests", async () => {
    const database = createTestLabD1Database();
    const created = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));
    const forwarded: string[] = [];

    const runtime = fakeRuntime({
      reportMediaReady: (runId) => {
        forwarded.push(runId);

        return Effect.succeed({ ok: true });
      },
    });

    const env = {
      LAB_STARTUP_DEADLINE: startupDeadline,
      LAB_DB: database.d1,
      RUNTIME_WORKER: runtime.binding,
    };

    const path = `${labUrl}/_api/runtime/runs/${created.runId}/media-ready`;

    try {
      for (const body of ["{}", '{"runId":"another_run","mediaPresent":false}']) {
        const response = await labWorker.fetch(
          new Request(path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          }),
          env,
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ ok: true });
      }

      for (const body of ["null", "[]", '"ready"', "42", "{", ""]) {
        const response = await labWorker.fetch(
          new Request(path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          }),
          env,
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
          error: "invalid_runtime_media_ready_request",
        });
      }

      const absent = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs/missing/media-ready`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
        env,
      );

      expect(absent.status).toBe(404);
      await expect(absent.json()).resolves.toEqual({ error: "lab_run_not_found" });
      expect(forwarded).toEqual([created.runId, created.runId]);
    } finally {
      database.close();
    }
  });

  it("rejects Lab presence heartbeats without an explicit media state", async () => {
    const database = createTestLabD1Database();

    const created = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

    const runtime = fakeRuntime();

    try {
      for (const body of [{}, { mediaPresent: null }, { mediaPresent: "false" }]) {
        const response = await labWorker.fetch(
          new Request(`${labUrl}/_api/runtime/presence?runId=${created.runId}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          {
            LAB_STARTUP_DEADLINE: startupDeadline,
            LAB_DB: database.d1,
            RUNTIME_WORKER: runtime.binding,
          },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
          error: "invalid_runtime_presence_request",
        });
      }

      expect(runtime.calls).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("returns a structured Start error when the Runtime Worker binding is disconnected, and logs it with the Run", async () => {
    const database = createTestLabD1Database();
    const logs = captureLabLogs();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Lab prompt"),
            ...realtimeChoices,
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: fakeRuntime({
            checkConversationInput: notRunning,
            startRun: notRunning,
          }).binding,
          log: logs.sink,
        },
      );

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        error: "runtime_worker_unavailable",
        reason: "service_binding_unavailable",
      });
      const runId = requireResponseHeader(response, "X-Lab-Run-Id");
      expect(runId).toMatch(/^lab_/);
      expect(logs.setupFailures()).toEqual([
        expect.objectContaining({
          runId,
          failureKind: "runtime_worker_unavailable",
          code: "service_binding_unavailable",
          reason: "Runtime Worker is not reachable through the RUNTIME_WORKER service binding.",
        }),
      ]);
    } finally {
      database.close();
    }
  });

  describe("a failure Runtime's contract does not name", () => {
    /** A failure no Runtime method declares, which Alchemy's stub passes on as the bridge sent it. */
    class RuntimeDefect extends Data.TaggedError("RuntimeDefect")<{ readonly message: string }> {}

    /** Runtime's answer to a call that failed so: the bridge's envelope of that failure. */
    const undeclaredFailure = () =>
      overTheBridge(Effect.fail(new RuntimeDefect({ message: "boom" })));

    /** The Start the page sends, and the wakes Lab asked of the Run's startup deadline. */
    async function startWith(runtime: RuntimeBinding) {
      const database = createTestLabD1Database();
      const logs = captureLabLogs();
      const woken: string[] = [];
      const armed: string[] = [];

      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Lab prompt"),
            ...realtimeChoices,
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: {
            getByName: (_name: string) => ({
              arm: async (runId: string, _expiresAt: number) => void armed.push(runId),
              wake: async (runId: string) => void woken.push(runId),
            }),
          },
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime,
          log: logs.sink,
        },
      );

      return { database, logs, response, woken, armed };
    }

    it("in Runtime's check of the Start's input answers Lab's typed 503 with the Run's id, not a 500, and ends the Run as failed", async () => {
      const { database, logs, response, armed } = await startWith({
        ...fakeRuntime().binding,
        checkConversationInput: undeclaredFailure,
      });

      try {
        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toMatchObject({
          error: "runtime_worker_unavailable",
          reason: "service_binding_fetch_failed",
        });
        const runId = requireResponseHeader(response, "X-Lab-Run-Id");
        expect(armed).toEqual([runId]);
        expect(logs.setupFailures()).toEqual([
          expect.objectContaining({
            runId,
            failureKind: "runtime_worker_unavailable",
            code: "service_binding_fetch_failed",
          }),
        ]);
        await expect(runLab(database.d1, getLabRun(runId))).resolves.toMatchObject({
          runId,
          outcome: "failed",
          endReason: "runtime_failed",
        });
      } finally {
        database.close();
      }
    });

    it("in Runtime's Start answers Lab's typed 503 with the Run's id, not a 500, and wakes the Run's startup deadline", async () => {
      const { database, logs, response, woken, armed } = await startWith({
        ...fakeRuntime().binding,
        startRun: undeclaredFailure,
      });

      try {
        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toMatchObject({
          error: "runtime_worker_unavailable",
          reason: "service_binding_fetch_failed",
        });
        const runId = requireResponseHeader(response, "X-Lab-Run-Id");
        // Whether Runtime started the Run is unknown: the armed deadline settles it, now.
        expect(armed).toEqual([runId]);
        expect(woken).toEqual([runId]);
        expect(logs.setupFailures()).toEqual([
          expect.objectContaining({
            runId,
            failureKind: "runtime_worker_unavailable",
            code: "service_binding_fetch_failed",
          }),
        ]);
      } finally {
        database.close();
      }
    });
  });

  it("does not synthesize a terminal Lab result after an ambiguous Runtime start failure", async () => {
    const database = createTestLabD1Database();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Lab prompt"),
            ...realtimeChoices,
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: fakeRuntime({
            // The call fails, and whether Runtime started the Run is unknown.
            startRun: () => Effect.die(new Error("ambiguous_service_binding_failure")),
          }).binding,
        },
      );

      expect(response.status).toBe(503);
      const runId = requireResponseHeader(response, "X-Lab-Run-Id");
      const stored = await runLab(database.d1, getLabRun(runId));

      if (stored === null) throw new Error("Expected the allocated Lab run.");
      expect(stored.endedAt).toBeUndefined();
      expect(stored.outcome).toBeUndefined();
      expect(stored.endReason).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it("rejects Lab runtime requests when the Runtime Worker binding is missing", async () => {
    const database = createTestLabD1Database();
    const logs = captureLabLogs();

    try {
      const response = await labWorker.fetch(
        new Request(`${labUrl}/_api/runtime/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profile: "realtime-v1",
            connection: { exchangeId: "initial", input: { sdp: "v=0" } },
            selection: providerLedRealtimeSelection,
            agentInput: labInput("Ask why"),
            ...realtimeChoices,
          }),
        }),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          log: logs.sink,
        },
      );

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        error: "runtime_worker_unavailable",
        reason: "missing_binding",
        message: "Runtime Worker is not reachable through the RUNTIME_WORKER service binding.",
        recovery:
          "Start the Runtime Worker first, restart the Lab Worker, then check /_api/runtime/health.",
      });
      const runId = requireResponseHeader(response, "X-Lab-Run-Id");
      expect(runId).toMatch(/^lab_/);
      expect(logs.setupFailures()).toEqual([
        expect.objectContaining({
          runId,
          failureKind: "runtime_worker_unavailable",
          code: "missing_binding",
        }),
      ]);
      await expect(runLab(database.d1, getLabRun(runId))).resolves.toMatchObject({
        runId,
        outcome: "failed",
        endReason: "runtime_failed",
      });
    } finally {
      database.close();
    }
  });

  it("relays Runtime's live events to the page as Runtime sends them, writing nothing", async () => {
    const statements: string[] = [];
    const database = createTestLabD1Database({ beforeRun: ({ sql }) => void statements.push(sql) });

    const created = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

    const stream = [
      sse("session.connected", { runId: created.runId, sessionId: "rtc_provider_call" }),
      sse("runtime.conversation_state", {
        runId: created.runId,
        phase: "live",
        step: "conversation",
        deadlineAt: null,
      }),
      sse("session.provider_event", { runId: created.runId, type: "response.created" }),
      sse("runtime.ending", { runId: created.runId, source: "participant_stopped" }),
      sse("session.closed", { runId: created.runId, reason: "test_complete" }),
    ].join("");

    const opened: unknown[] = [];

    const runtime = fakeRuntime({
      openRunEvents: (runId, query) => {
        opened.push({ runId, query });

        return Effect.succeed(new Blob([stream]).stream());
      },
    });

    try {
      statements.length = 0;

      const response = await labWorker.fetch(
        new Request(
          `${labUrl}/_api/runtime/events?runId=${created.runId}&sessionId=rtc_provider_call&durationMs=480000`,
        ),
        {
          LAB_STARTUP_DEADLINE: startupDeadline,
          LAB_DB: database.d1,
          RUNTIME_WORKER: runtime.binding,
        },
      );

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe(stream);
      expect(opened).toEqual([
        { runId: created.runId, query: { sessionId: "rtc_provider_call", durationMs: "480000" } },
      ]);
      expect(statements).toEqual([]);
    } finally {
      database.close();
    }
  });
});

function requireResponseHeader(response: Response, name: string): string {
  const value = response.headers.get(name);

  if (value === null) {
    throw new Error(`missing_test_response_header:${name}`);
  }

  return value;
}

function sse<Data>(event: string, data: Data): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

describe("Lab media attachment route", () => {
  it("forwards a media attachment upgrade only for an existing Lab Run", async () => {
    const database = createTestLabD1Database();
    const forwarded: { path: string; upgrade: string | null }[] = [];

    // Runtime's binding forwards the media upgrade to the Run's controller.
    const runtime = fakeRuntime(
      {},
      {
        fetch: async (request: Request) => {
          forwarded.push({
            path: new URL(request.url).pathname,
            upgrade: request.headers.get("Upgrade"),
          });

          return new Response("attached", { status: 202 });
        },
      },
    );

    const env = { LAB_DB: database.d1, RUNTIME_WORKER: runtime.binding };

    try {
      const created = await runLab(database.d1, createLabRun());

      const attach = (runId: string, upgrade: boolean) =>
        labWorker.fetch(
          new Request(`${labUrl}/_api/runtime/runs/${runId}/media`, {
            headers: upgrade ? { Upgrade: "websocket" } : {},
          }),
          env,
        );

      const plain = await attach(created.runId, false);
      expect({ status: plain.status, body: await plain.json() }).toEqual({
        status: 426,
        body: { error: "media_attachment_upgrade_required" },
      });
      const unknown = await attach("lab_unknown", true);
      expect({ status: unknown.status, body: await unknown.json() }).toEqual({
        status: 404,
        body: { error: "lab_run_not_found" },
      });
      expect(forwarded).toEqual([]);
      const accepted = await attach(created.runId, true);
      expect({ status: accepted.status, body: await accepted.text() }).toEqual({
        status: 202,
        body: "attached",
      });
      expect(forwarded).toEqual([
        {
          path: `/_runtime/controllers/${encodeURIComponent(created.runId)}/attachment`,
          upgrade: "websocket",
        },
      ]);
    } finally {
      database.close();
    }
  });
});
