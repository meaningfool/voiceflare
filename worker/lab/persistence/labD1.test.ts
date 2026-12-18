import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { heldClock } from "../../providers/openaiRealtime/testing/heldClock.ts";
import { runLab } from "../testing/labDatabase.ts";

import {
  createLabRun,
  getLabRun,
  getLabStartRequest,
  listLabRuns,
  persistLabRunTranscriptSnapshot,
  recordLabRunSettings,
  recordLabRunSetupFailureEnd,
} from "./labD1.ts";
import { persistLabTerminalResult, getLabTerminalResult } from "./labTerminalResults.ts";
import { getLabStartupState } from "./labStartup.ts";
import type { RuntimeTerminalResult } from "../../shared/contracts/runtimeTerminalResult.ts";
import { createRuntimeTranscriptSnapshot } from "../../shared/runtimeTranscriptSnapshot.ts";
import {
  createTestLabD1Database,
  type D1DatabaseCapability,
  type D1PreparedStatementCapability,
  type TestD1DatabaseHandle,
} from "../../shared/testing/d1.ts";

let database: TestD1DatabaseHandle;

/** The identifier a Run is allocated under when its Start names no attempt. */
const mintRunId = () => "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  database = createTestLabD1Database();
});

function interleaveAfterSnapshotWrite(
  db: D1DatabaseCapability,
  interleave: () => Promise<void>,
): D1DatabaseCapability {
  let snapshotWriteCompleted = false;
  let interleaved = false;

  const wrap = (
    statement: D1PreparedStatementCapability,
    query: string,
  ): D1PreparedStatementCapability => ({
    bind: (...values) => wrap(statement.bind(...values), query),
    run: () => statement.run(),
    // Effect SQL runs every statement with `all()`: the snapshot's write, then the read after it.
    all: async () => {
      if (
        snapshotWriteCompleted &&
        !interleaved &&
        query.trimStart().startsWith("SELECT") &&
        query.includes("transcript_revision")
      ) {
        interleaved = true;
        await interleave();
      }

      const result = await statement.all();

      if (query.includes("SET transcript_json = ?") && query.includes("transcript_revision = ?")) {
        snapshotWriteCompleted = true;
      }

      return result;
    },
    first: () => statement.first(),
  });

  return {
    prepare: (query) => wrap(db.prepare(query), query),
  };
}

afterEach(() => {
  database.close();
});

describe("Lab D1 persistence", () => {
  it("rejects corrupted retained Start timing rather than renewing the deadline", async () => {
    const startAttempt = { attemptId: "2e949a49-15d5-49c3-8d82-5e7fc0f71fb5", requestJson: "{}" };
    const run = await runLab(database.d1, createLabRun({ startAttempt }));
    await database.d1
      .prepare("UPDATE lab_runs SET started_at = 'unchecked' WHERE run_id = ?")
      .bind(run.runId)
      .run();
    await expect(runLab(database.d1, createLabRun({ startAttempt }))).rejects.toThrow();
  });

  it("reads a saved Start request only when it carries the admitted selection and inputs", async () => {
    const selection = {
      conversation: { id: "provider-led", version: 1 },
      execution: { id: "realtime", version: 1 },
    };

    const saved = {
      profile: "realtime-v1",
      connection: { exchangeId: "start", input: { sdp: "private-offer" } },
      selection,
      agentInput: { contract: "provider-led-input/v1" },
    };

    const readSaved = async (attemptId: string, requestJson: string) => {
      const run = await runLab(
        database.d1,
        createLabRun({
          startAttempt: { attemptId, requestJson },
        }),
      );

      return runLab(database.d1, getLabStartRequest(run.runId));
    };

    await expect(
      readSaved("2e949a49-15d5-49c3-8d82-5e7fc0f71fb1", JSON.stringify(saved)),
    ).resolves.toEqual({
      profile: "realtime-v1",
      selection,
      agentInput: { contract: "provider-led-input/v1" },
    });
    // A request saved before #108 names its reasoning effort beside its settings, which a later one
    // never does, and is still read; a language is any language tag.
    const settings = { model: "gpt-realtime-2.1", reasoningEffort: "low" };
    await expect(
      readSaved(
        "2e949a49-15d5-49c3-8d82-5e7fc0f71fb2",
        JSON.stringify({ ...saved, reasoningEffort: "high", language: "fr" }),
      ),
    ).resolves.toMatchObject({ reasoningEffort: "high", language: "fr" });
    await expect(
      readSaved(
        "2e949a49-15d5-49c3-8d82-5e7fc0f71fb3",
        JSON.stringify({ ...saved, executionSettings: settings, language: "fr-CA" }),
      ),
    ).resolves.toMatchObject({ executionSettings: settings, language: "fr-CA" });
    const { selection: _selection, ...missingSelection } = saved;

    for (const [index, invalid] of [
      missingSelection,
      { ...saved, profile: 42 },
      { ...saved, selection: { ...selection, execution: { id: "realtime", version: "1" } } },
      { ...saved, language: "english" },
    ].entries())
      await expect(
        readSaved(`2e949a49-15d5-49c3-8d82-5e7fc0f71fc${String(index)}`, JSON.stringify(invalid)),
      ).rejects.toThrow();
    const unsaved = await runLab(database.d1, createLabRun());
    await expect(runLab(database.d1, getLabStartRequest(unsaved.runId))).resolves.toBeNull();
    await expect(runLab(database.d1, getLabStartRequest("lab_missing"))).resolves.toBeNull();
  });

  it("retains a model with no output cap, as Gemini Live reports it, and keeps no cap", async () => {
    const run = await runLab(database.d1, createLabRun());
    await runLab(
      database.d1,
      recordLabRunSettings({
        runId: run.runId,
        settingsSummary: { model: "gemini-4-live", voice: "Puck", silenceDurationMs: 1_200 },
      }),
    );

    const detail = await runLab(database.d1, getLabRun(run.runId));

    expect(detail).toMatchObject({ executionModel: "gemini-4-live" });
    expect(detail).not.toHaveProperty("maxOutputTokens");
  });

  it("retains selected model and output cap, and keeps each turn as delivered, a repeat of it recognised and a changed field refused", async () => {
    const run = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));
    await runLab(
      database.d1,
      recordLabRunSettings({
        runId: run.runId,
        settingsSummary: { model: "gpt-realtime-2.1", maxOutputTokens: 1024 },
      }),
    );

    const reply = {
      role: "conversationAgent",
      text: "What surprised you?",
      step: "conversation",
      outputId: "reply-1",
      replyId: "resp_1",
      cut: false,
      outputTokens: 812,
    } as const;

    const snapshot = await createRuntimeTranscriptSnapshot(1, { turns: [reply] });

    await expect(
      runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot })),
    ).resolves.toMatchObject({ status: "stored" });
    await expect(runLab(database.d1, getLabRun(run.runId))).resolves.toMatchObject({
      executionModel: "gpt-realtime-2.1",
      maxOutputTokens: 1024,
      transcript: { turns: [reply] },
    });
    await expect(
      runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot })),
    ).resolves.toMatchObject({ status: "idempotent", requestedMatches: true });

    // The same revision with other output tokens is another transcript: its digest differs.
    const changed = await createRuntimeTranscriptSnapshot(1, {
      turns: [{ ...reply, outputTokens: 813 }],
    });

    expect(changed.digest).not.toBe(snapshot.digest);
    await expect(
      runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot: changed })),
    ).resolves.toMatchObject({ status: "conflict", requestedMatches: false });
  });

  it("keeps setup-failure persistence out of current transcript state", async () => {
    const run = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

    const snapshot = await createRuntimeTranscriptSnapshot(1, {
      turns: [{ role: "participant", text: "The Runtime is already active." }],
    });

    await runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot }));

    await expect(
      runLab(
        database.d1,
        recordLabRunSetupFailureEnd({
          runId: run.runId,
          endedAt: 1_700_000_030_000,
        }),
      ),
    ).resolves.toBe(false);
    expect((await runLab(database.d1, getLabRun(run.runId)))?.endedAt).toBeUndefined();
  });

  it("reports the actual Lab snapshot winner when a higher revision races the receipt", async () => {
    const run = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

    const first = await createRuntimeTranscriptSnapshot(1, {
      turns: [{ role: "participant", text: "First." }],
    });

    const second = await createRuntimeTranscriptSnapshot(2, {
      turns: [
        { role: "participant", text: "First." },
        { role: "conversationAgent", text: "Second." },
      ],
    });

    const racingDb = interleaveAfterSnapshotWrite(database.d1, async () => {
      await runLab(
        database.d1,
        persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot: second }),
      );
    });

    await expect(
      runLab(racingDb, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot: first })),
    ).resolves.toMatchObject({
      status: "stale",
      storedSnapshot: {
        revision: second.revision,
        digest: second.digest,
        turnCount: second.turnCount,
      },
      requestedMatches: false,
    });
  });

  it("creates, lists, opens, updates, and ends Lab Runs", async () => {
    const promptProvenance = {
      promptId: "sample-prompt",
      promptFileName: "sample-prompt.md",
      contentHash: "fnv1a64:1234",
    };

    await expect(
      runLab(
        database.d1,
        heldClock(1_700_000_000_000).provide(createLabRun({ promptProvenance, mintRunId })),
      ),
    ).resolves.toEqual({
      runId: "lab_00000000-0000-4000-8000-000000000001",
      startedAt: 1_700_000_000_000,
      created: true,
    });

    const snapshot = await createRuntimeTranscriptSnapshot(1, {
      turns: [{ role: "participant", text: "It worked." }],
    });

    await expect(
      runLab(
        database.d1,
        persistLabRunTranscriptSnapshot({
          runId: "lab_00000000-0000-4000-8000-000000000001",
          snapshot,
        }),
      ),
    ).resolves.toMatchObject({ status: "stored" });

    const result: RuntimeTerminalResult = {
      runId: "lab_00000000-0000-4000-8000-000000000001",
      outcome: "completed",
      reason: "participant_stopped",
      liveAt: 1_700_000_001_000,
      endedAt: 1_700_000_030_000,
      transcriptSnapshot: {
        revision: snapshot.revision,
        digest: snapshot.digest,
        turnCount: snapshot.turnCount,
      },
      transcriptCompleteness: "complete",
      transcriptIncompleteReasons: [],
      runtimeUsage: { completeness: "complete", observations: [] },
    };

    await expect(runLab(database.d1, persistLabTerminalResult(result))).resolves.toBe("completed");

    await expect(runLab(database.d1, listLabRuns())).resolves.toEqual([
      {
        runId: "lab_00000000-0000-4000-8000-000000000001",
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_030_000,
        outcome: "ended",
        endReason: "participant_stopped",
        transcriptTurnCount: 1,
      },
    ]);
    await expect(
      runLab(database.d1, getLabRun("lab_00000000-0000-4000-8000-000000000001")),
    ).resolves.toEqual({
      runId: "lab_00000000-0000-4000-8000-000000000001",
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_030_000,
      outcome: "ended",
      endReason: "participant_stopped",
      transcriptTurnCount: 1,
      transcript: {
        turns: [
          {
            role: "participant",
            text: "It worked.",
          },
        ],
      },
      terminalResult: result,
    });
  });

  // A participant who left ends the Run as a disconnect, and one who never spoke within the
  // Start's silence limit as silent. A failure fails it, and so does a provider failure that ended
  // a closing, which keeps its reason; a result from a Runtime that names no reason reads as a
  // failure.
  it.each([
    { reason: "participant_disconnected", outcome: "ended", endReason: "participant_disconnected" },
    { reason: "participant_silent", outcome: "ended", endReason: "participant_silent" },
    { reason: "runtime_failed", outcome: "failed", endReason: "runtime_failed" },
    { reason: "agent_requested_end", outcome: "failed", endReason: "agent_requested_end" },
    { reason: undefined, outcome: "failed", endReason: "runtime_failed" },
  ] as const)(
    "stores an interrupted Run whose reason is $reason as $outcome/$endReason",
    async ({ reason, outcome, endReason }) => {
      const run = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

      const snapshot = await createRuntimeTranscriptSnapshot(1, {
        turns: [{ role: "participant", text: "I have to go." }],
      });

      await runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot }));

      const interrupted: Extract<RuntimeTerminalResult, { outcome: "interrupted" }> = {
        runId: run.runId,
        outcome: "interrupted",
        liveAt: 1_700_000_001_000,
        endedAt: 1_700_000_030_000,
        transcriptSnapshot: {
          revision: snapshot.revision,
          digest: snapshot.digest,
          turnCount: snapshot.turnCount,
        },
        transcriptCompleteness: "complete",
        transcriptIncompleteReasons: [],
        runtimeUsage: { completeness: "complete", observations: [] },
      };

      const result: RuntimeTerminalResult =
        reason === undefined ? interrupted : { ...interrupted, reason };

      await expect(runLab(database.d1, persistLabTerminalResult(result))).resolves.toBe(
        "completed",
      );
      await expect(runLab(database.d1, listLabRuns())).resolves.toEqual([
        {
          runId: run.runId,
          startedAt: 1_700_000_000_000,
          endedAt: 1_700_000_030_000,
          outcome,
          endReason,
          transcriptTurnCount: 1,
        },
      ]);
      await expect(runLab(database.d1, getLabTerminalResult(run.runId))).resolves.toEqual(result);
    },
  );

  it("stores a Run whose state Runtime lost as failed/runtime_failed, keeps its result as delivered, and refuses it as a conflict once another result is stored", async () => {
    const run = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

    const snapshot = await createRuntimeTranscriptSnapshot(1, {
      turns: [{ role: "participant", text: "Said before the loss." }],
    });

    await runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot }));

    const lost: RuntimeTerminalResult = {
      runId: run.runId,
      outcome: "lost",
      endedAt: 1_700_000_030_000,
      runtimeUsage: { completeness: "incomplete", observations: [] },
      runtimeVersion: "runtime-version-test",
    };

    await expect(runLab(database.d1, persistLabTerminalResult(lost))).resolves.toBe("completed");
    await expect(runLab(database.d1, persistLabTerminalResult(lost))).resolves.toBe("idempotent");
    await expect(runLab(database.d1, listLabRuns())).resolves.toEqual([
      {
        runId: run.runId,
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_030_000,
        outcome: "failed",
        endReason: "runtime_failed",
        transcriptTurnCount: 1,
      },
    ]);
    await expect(runLab(database.d1, getLabTerminalResult(run.runId))).resolves.toEqual(lost);

    // A Run whose result Lab already stored, sent lost once Runtime lost its state: a conflict.
    const delivered = await runLab(
      database.d1,
      heldClock(1_700_000_000_000).provide(createLabRun()),
    );

    await runLab(
      database.d1,
      persistLabRunTranscriptSnapshot({ runId: delivered.runId, snapshot }),
    );

    const completed: RuntimeTerminalResult = {
      runId: delivered.runId,
      outcome: "completed",
      reason: "participant_stopped",
      liveAt: 1_700_000_001_000,
      endedAt: 1_700_000_030_000,
      transcriptSnapshot: {
        revision: snapshot.revision,
        digest: snapshot.digest,
        turnCount: snapshot.turnCount,
      },
      transcriptCompleteness: "complete",
      transcriptIncompleteReasons: [],
      runtimeUsage: { completeness: "complete", observations: [] },
    };

    await expect(runLab(database.d1, persistLabTerminalResult(completed))).resolves.toBe(
      "completed",
    );
    await expect(
      runLab(database.d1, persistLabTerminalResult({ ...lost, runId: delivered.runId })),
    ).resolves.toBe("completion_conflict");
    await expect(runLab(database.d1, getLabTerminalResult(delivered.runId))).resolves.toEqual(
      completed,
    );
  });

  it("preserves historical ended Lab Runs without an end reason", async () => {
    const created = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

    await database.d1
      .prepare("UPDATE lab_runs SET ended_at = ?, outcome = ? WHERE run_id = ?")
      .bind(1_700_000_030_000, "ended", created.runId)
      .run();

    await expect(runLab(database.d1, listLabRuns())).resolves.toEqual([
      {
        runId: created.runId,
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_030_000,
        outcome: "ended",
        transcriptTurnCount: 0,
      },
    ]);
    await expect(runLab(database.d1, getLabRun(created.runId))).resolves.toEqual({
      runId: created.runId,
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_030_000,
      outcome: "ended",
      transcriptTurnCount: 0,
      transcript: {
        turns: [],
      },
    });
  });

  it("preserves malformed-row failures at each Lab persistence ingress", async () => {
    const created = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

    await database.d1
      .prepare("UPDATE lab_runs SET started_at = ? WHERE run_id = ?")
      .bind("invalid", created.runId)
      .run();

    await expect(runLab(database.d1, getLabRun(created.runId))).rejects.toMatchObject({
      reason: "invalid_lab_row",
    });

    await database.d1
      .prepare("UPDATE lab_runs SET started_at = ?, max_output_tokens = ? WHERE run_id = ?")
      .bind(1_700_000_000_000, "unlimited", created.runId)
      .run();
    await expect(runLab(database.d1, getLabRun(created.runId))).rejects.toMatchObject({
      reason: "invalid_lab_row",
    });

    await database.d1
      .prepare(
        "UPDATE lab_runs SET max_output_tokens = NULL, transcript_digest = ? WHERE run_id = ?",
      )
      .bind("invalid", created.runId)
      .run();

    const snapshot = await createRuntimeTranscriptSnapshot(1, {
      turns: [{ role: "participant", text: "Still owned by the Runtime." }],
    });

    await expect(
      runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: created.runId, snapshot })),
    ).rejects.toMatchObject({ reason: "invalid_lab_row" });

    // Restore transcript_digest and verify startup and terminal-result ingress reject malformed SQLite rows.
    await database.d1
      .prepare("UPDATE lab_runs SET transcript_digest = ?, startup_expires_at = ? WHERE run_id = ?")
      .bind("sha256:" + "0".repeat(64), "invalid", created.runId)
      .run();
    await expect(runLab(database.d1, getLabStartupState(created.runId))).rejects.toThrow();

    await database.d1
      .prepare(
        "UPDATE lab_runs SET startup_expires_at = 1700000030000, terminal_result_json = ? WHERE run_id = ?",
      )
      .bind(JSON.stringify({ outcome: "completed" }), created.runId)
      .run();
    await expect(runLab(database.d1, getLabTerminalResult(created.runId))).rejects.toThrow();

    await database.d1
      .prepare("UPDATE lab_runs SET terminal_result_json = ? WHERE run_id = ?")
      .bind(
        JSON.stringify({
          runId: "another_run",
          outcome: "failed_to_start",
          endedAt: 1,
          runtimeUsage: { completeness: "complete", observations: [] },
        }),
        created.runId,
      )
      .run();
    await expect(runLab(database.d1, getLabTerminalResult(created.runId))).rejects.toThrow();

    await database.d1
      .prepare(
        "UPDATE lab_runs SET terminal_result_json = NULL, transcript_turn_count = ? WHERE run_id = ?",
      )
      .bind("invalid", created.runId)
      .run();
    await expect(runLab(database.d1, getLabTerminalResult(created.runId))).rejects.toThrow();
  });
});
