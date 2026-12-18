import { Effect } from "effect";
import { providerLedRealtimeSelection } from "../../shared/contracts/conversationSelection.ts";
import { runLab } from "../testing/labDatabase.ts";
import { providerLedInputBuilder } from "../../../src/apps/lab/data/conversationPresets.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestLabD1Database, type TestD1DatabaseHandle } from "../../shared/testing/d1.ts";
import { heldClock } from "../../providers/openaiRealtime/testing/heldClock.ts";
import {
  createLabRun,
  getLabRun,
  persistLabRunTranscriptSnapshot,
  recordLabRunSetupFailureEnd,
} from "./labD1.ts";
import {
  decideLabStartup,
  getLabStartupState,
  recordLabRuntimeDispatchIntent,
  resolveOverdueLabStartup,
} from "./labStartup.ts";
import {
  labCompletion,
  labReadiness,
  labWorkerTestHarness,
  settleLabStartup,
} from "../testing/labWorker.ts";
import { getLabTerminalResult } from "./labTerminalResults.ts";
import { createRuntimeTranscriptSnapshot } from "../../shared/runtimeTranscriptSnapshot.ts";
import type { RuntimeTerminalResult } from "../../shared/contracts/runtimeTerminalResult.ts";
import { fakeRuntime } from "../../runtime/testing/fakeRuntime.ts";
import { realtimeRecommendedSettings } from "../../providers/openaiRealtime/settings.ts";
import {
  RuntimeRefused,
  type RequiredStopAcknowledgement,
} from "../../shared/contracts/runtime.ts";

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

let database: TestD1DatabaseHandle;

beforeEach(() => {
  database = createTestLabD1Database();
});

afterEach(() => database.close());

describe("Lab authoritative startup and canonical result receipts", () => {
  it("sends no Start once the page's setup failure ends the Run, and the Run cannot go live", async () => {
    const clock = heldClock(1_700_000_000_000);
    const run = await runLab(database.d1, clock.provide(createLabRun()));
    clock.set(run.startedAt + 1);

    // The page names its own time, which need not be a whole millisecond; Lab decides the failed
    // start at its own.
    await expect(
      runLab(
        database.d1,
        clock.provide(
          recordLabRunSetupFailureEnd({ runId: run.runId, endedAt: run.startedAt + 0.5 }),
        ),
      ),
    ).resolves.toBe(true);

    // The Start that was on its way reaches its dispatch after the failure: Lab may not send it.
    const dispatch = await runLab(
      database.d1,
      recordLabRuntimeDispatchIntent(run.runId, run.startedAt + 2),
    );

    expect(dispatch).toMatchObject({
      status: "failed",
      dispatchIntentAt: null,
      stopRequired: false,
    });

    await expect(
      runLab(
        database.d1,
        decideLabStartup({
          runId: run.runId,
          decision: "succeeded",
          reason: "readiness_confirmed",
          now: run.startedAt + 3,
        }),
      ),
    ).resolves.toMatchObject({ status: "failed", decidedAt: run.startedAt + 1 });
    await expect(runLab(database.d1, getLabRun(run.runId))).resolves.toMatchObject({
      endedAt: run.startedAt + 0.5,
      outcome: "failed",
      endReason: "runtime_failed",
    });
  });

  it("refuses the page's setup failure once the Start is on its way, which then goes live", async () => {
    const run = await runLab(database.d1, createLabRun());
    await runLab(database.d1, recordLabRuntimeDispatchIntent(run.runId, run.startedAt));

    await expect(
      runLab(
        database.d1,
        recordLabRunSetupFailureEnd({ runId: run.runId, endedAt: run.startedAt + 1 }),
      ),
    ).resolves.toBe(false);

    await expect(
      runLab(
        database.d1,
        decideLabStartup({
          runId: run.runId,
          decision: "succeeded",
          reason: "readiness_confirmed",
          now: run.startedAt + 2,
        }),
      ),
    ).resolves.toMatchObject({ status: "succeeded", stopRequired: false });
    expect(await runLab(database.d1, getLabRun(run.runId))).not.toHaveProperty("endedAt");
  });

  it("retains committed success across a lost readiness reply and the original expiry", async () => {
    const run = await runLab(database.d1, createLabRun());
    await runLab(database.d1, recordLabRuntimeDispatchIntent(run.runId, run.startedAt));
    await labReadiness(
      { runId: run.runId, liveAt: run.startedAt + 1 },
      {
        LAB_DB: database.d1,
      },
    );

    const recovered = await runLab(
      database.d1,
      resolveOverdueLabStartup(run.runId, run.startedAt + 30_001),
    );

    expect(recovered).toMatchObject({
      status: "succeeded",
      expiresAt: run.startedAt + 30_000,
      reason: "readiness_confirmed",
      stopRequired: false,
    });

    const repeated = await labReadiness(
      { runId: run.runId, liveAt: run.startedAt + 1 },
      {
        LAB_DB: database.d1,
      },
    );

    expect(repeated).toMatchObject({
      answered: { runId: run.runId, disposition: "succeeded", stopRequired: false },
    });
  });

  it("expires startup finally and recovers required-stop when the first reply is lost", async () => {
    const run = await runLab(database.d1, createLabRun());
    await runLab(database.d1, recordLabRuntimeDispatchIntent(run.runId, run.startedAt));
    const received: unknown[] = [];
    let acknowledge = false;

    const env = {
      LAB_DB: database.d1,
      RUNTIME_WORKER: fakeRuntime({
        stopFailedStart: (runId) => {
          received.push(runId);

          // The first reply is lost: the call fails, unanswered.
          return acknowledge
            ? Effect.succeed<RequiredStopAcknowledgement>({
                runId,
                accepted: true,
                acceptance: "accepted",
              })
            : Effect.die(new Error("reply_lost"));
        },
      }).binding,
    };

    const failed = await settleLabStartup(env, run.runId, run.startedAt + 30_000);
    expect(failed).toMatchObject({
      status: "failed",
      reason: "deadline_expired",
      expiresAt: run.startedAt + 30_000,
      stopRequired: true,
      stopAcknowledgedAt: null,
      stopAttemptCount: 1,
    });

    const late = await labReadiness({ runId: run.runId, liveAt: run.startedAt + 1 }, env);

    expect(late).toMatchObject({ answered: { disposition: "failed", stopRequired: true } });
    acknowledge = true;
    const recovered = await settleLabStartup(env, run.runId, run.startedAt + 40_000);
    expect(recovered?.stopAcknowledgedAt).toEqual(expect.any(Number));
    // Runtime accepted this Run and it went live, so its result stays Runtime's to publish.
    expect(await runLab(database.d1, getLabTerminalResult(run.runId))).toBeNull();
    expect(received).toEqual([run.runId, run.runId]);
  });

  it("keeps a not-accepted stop until its failed start is recorded", async () => {
    const run = await runLab(database.d1, createLabRun());
    await runLab(database.d1, recordLabRuntimeDispatchIntent(run.runId, run.startedAt));

    const runtime = fakeRuntime({
      stopFailedStart: (runId) =>
        Effect.succeed<RequiredStopAcknowledgement>({
          runId,
          accepted: true,
          acceptance: "not_accepted",
        }),
    }).binding;

    const failingResultWrite: typeof database.d1 = {
      prepare(sql) {
        if (sql.includes("SET terminal_result_json")) throw new Error("result_write_failed");

        return database.d1.prepare(sql);
      },
    };

    const failed = await settleLabStartup(
      { LAB_DB: failingResultWrite, RUNTIME_WORKER: runtime },
      run.runId,
      run.startedAt + 30_000,
    );

    expect(failed).toMatchObject({ status: "failed", stopAcknowledgedAt: null });
    expect(await runLab(database.d1, getLabTerminalResult(run.runId))).toBeNull();

    const recovered = await settleLabStartup(
      { LAB_DB: database.d1, RUNTIME_WORKER: runtime },
      run.runId,
      run.startedAt + 40_000,
    );

    expect(recovered?.stopAcknowledgedAt).toEqual(expect.any(Number));
    expect(await runLab(database.d1, getLabTerminalResult(run.runId))).toMatchObject({
      runId: run.runId,
      outcome: "failed_to_start",
      runtimeUsage: { completeness: "complete", observations: [] },
    });
  });

  it("pairs truthful post-Live evidence after failed startup and seals usage without requiring completeness", async () => {
    const run = await runLab(database.d1, createLabRun());
    await runLab(database.d1, recordLabRuntimeDispatchIntent(run.runId, run.startedAt));
    await runLab(database.d1, resolveOverdueLabStartup(run.runId, run.startedAt + 30_000));

    const snapshot = await createRuntimeTranscriptSnapshot(1, {
      turns: [{ role: "participant", text: "Feedback" }],
    });

    await runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot }));

    const result: RuntimeTerminalResult = {
      runId: run.runId,
      outcome: "interrupted",
      liveAt: run.startedAt + 1,
      endedAt: run.startedAt + 30_001,
      transcriptSnapshot: {
        revision: snapshot.revision,
        digest: snapshot.digest,
        turnCount: snapshot.turnCount,
      },
      transcriptCompleteness: "incomplete",
      transcriptIncompleteReasons: [{ kind: "conversation_evidence_gap" }],
      runtimeUsage: {
        completeness: "incomplete",
        observations: [
          {
            componentRole: "speech_to_speech",
            provider: "openai",
            model: "lab-model-override",
            measure: "output_audio",
            unit: "token",
            quantity: 12,
          },
        ],
      },
    };

    const env = { LAB_DB: database.d1 };
    expect(await labCompletion(result, env)).toMatchObject({ answered: { status: "completed" } });
    expect(await labCompletion(result, env)).toMatchObject({ answered: { status: "idempotent" } });
    expect(await runLab(database.d1, getLabTerminalResult(run.runId))).toEqual(result);
    expect((await runLab(database.d1, getLabRun(run.runId)))?.transcript).toEqual(
      snapshot.transcript,
    );
    expect((await runLab(database.d1, getLabStartupState(run.runId)))?.status).toBe("failed");

    const changed: RuntimeTerminalResult = {
      ...result,
      runtimeUsage: { completeness: "complete", observations: [] },
    };

    expect(await labCompletion(changed, env)).toMatchObject({ refused: { status: 409 } });
    const later = await createRuntimeTranscriptSnapshot(2, { turns: [] });
    expect(
      await runLab(
        database.d1,
        persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot: later }),
      ),
    ).toMatchObject({ status: "sealed" });
  });

  it("fails pending startup from terminal evidence before its matching Transcript arrives", async () => {
    const run = await runLab(database.d1, createLabRun());
    await runLab(database.d1, recordLabRuntimeDispatchIntent(run.runId, run.startedAt));

    const snapshot = await createRuntimeTranscriptSnapshot(1, {
      turns: [{ role: "participant", text: "Feedback" }],
    });

    const result: RuntimeTerminalResult = {
      runId: run.runId,
      outcome: "interrupted",
      liveAt: run.startedAt + 1,
      endedAt: run.startedAt + 2,
      transcriptSnapshot: {
        revision: snapshot.revision,
        digest: snapshot.digest,
        turnCount: snapshot.turnCount,
      },
      transcriptCompleteness: "incomplete",
      transcriptIncompleteReasons: [{ kind: "conversation_evidence_gap" }],
      runtimeUsage: { completeness: "incomplete", observations: [] },
    };

    const env = { LAB_DB: database.d1 };
    expect(await labCompletion(result, env)).toMatchObject({ refused: { status: 503 } });
    expect(await runLab(database.d1, getLabStartupState(run.runId))).toMatchObject({
      status: "failed",
      reason: "terminal_result_received",
      stopRequired: true,
    });
    expect(await runLab(database.d1, getLabTerminalResult(run.runId))).toBeNull();
    expect(await labReadiness({ runId: run.runId, liveAt: result.liveAt }, env)).toMatchObject({
      answered: { disposition: "failed" },
    });
    expect(
      await runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot })),
    ).toMatchObject({ status: "stored" });
    expect(await labCompletion(result, env)).toHaveProperty("answered");
    expect(await runLab(database.d1, getLabTerminalResult(run.runId))).toEqual(result);
  });

  it("keeps dispatched Start failure separate from late truthful execution evidence", async () => {
    const env = {
      LAB_DB: database.d1,
      LAB_STARTUP_DEADLINE: {
        getByName: (_name: string) => ({
          arm: async (_runId: string, _expiry: number) => {},
          wake: async (_runId: string) => {},
        }),
      },
      RUNTIME_WORKER: fakeRuntime({
        startRun: () =>
          Effect.fail(new RuntimeRefused({ status: 500, error: "connection_reply_failed" })),
      }).binding,
    };

    const start = await labWorkerTestHarness.fetch(
      new Request("http://localhost:8795/_api/runtime/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selection: providerLedRealtimeSelection,
          profile: "realtime-v1",
          connection: { exchangeId: "initial", input: { sdp: "v=0" } },
          agentInput: labInput("Lab prompt"),
          executionSettings: realtimeRecommendedSettings,
          language: "en",
        }),
      }),
      env,
    );

    expect(start.status).toBe(500);
    const runId = start.headers.get("X-Lab-Run-Id");

    if (runId === null) throw new Error("missing_lab_run_id");
    expect(await runLab(database.d1, getLabStartupState(runId))).toMatchObject({
      status: "failed",
      stopRequired: true,
    });
    expect(await runLab(database.d1, getLabRun(runId))).not.toHaveProperty("endedAt");

    const snapshot = await createRuntimeTranscriptSnapshot(1, {
      turns: [{ role: "participant", text: "Feedback" }],
    });

    expect(
      await runLab(database.d1, persistLabRunTranscriptSnapshot({ runId, snapshot })),
    ).toMatchObject({
      status: "stored",
    });
  });

  it("receives a failed-to-start result with no invented Live or Transcript evidence", async () => {
    const run = await runLab(database.d1, createLabRun());

    const result: RuntimeTerminalResult = {
      runId: run.runId,
      outcome: "failed_to_start",
      endedAt: run.startedAt + 1,
      runtimeUsage: { completeness: "incomplete", observations: [] },
    };

    const env = { LAB_DB: database.d1 };
    expect(await labCompletion(result, env)).toHaveProperty("answered");
    expect(await runLab(database.d1, getLabTerminalResult(run.runId))).toEqual(result);
    expect((await runLab(database.d1, getLabStartupState(run.runId)))?.status).toBe("failed");
  });
});
