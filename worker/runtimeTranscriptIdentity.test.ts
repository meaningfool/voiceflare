import { runLab } from "./lab/testing/labDatabase.ts";
import { Schema } from "effect";
import type { Json } from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";

import {
  createLabRun,
  getLabRun,
  persistLabRunTranscriptSnapshot,
} from "./lab/persistence/labD1.ts";
import type { DeliveryAnswer } from "./runtime/testing/deliveryAnswer.ts";
import { labCompletion, labTranscript } from "./lab/testing/labWorker.ts";
import { runtimeTranscriptUpdatedCallbackType } from "./shared/runtimeControllerCallback.ts";
import type { RuntimeTerminalResult } from "./shared/contracts/runtimeTerminalResult.ts";
import {
  createRuntimeTranscriptSnapshot,
  type RuntimeTranscript,
  type RuntimeTranscriptSnapshot,
} from "./shared/runtimeTranscriptSnapshot.ts";
import { createTestLabD1Database, type TestD1DatabaseHandle } from "./shared/testing/d1.ts";
import { loose } from "./shared/testing/schemaReads.ts";
import { heldClock } from "./providers/openaiRealtime/testing/heldClock.ts";

/** The result of a Run that completed. */
type CompletedResult = Extract<RuntimeTerminalResult, { outcome: "completed" }>;

const labDatabases: TestD1DatabaseHandle[] = [];

afterEach(() => {
  for (const database of labDatabases.splice(0)) {
    database.close();
  }
});

describe("Runtime Transcript identity persistence", () => {
  it("keeps Lab persistence isomorphic", async () => {
    const database = createTestLabD1Database();
    labDatabases.push(database);
    const run = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));
    const empty = await snapshot(0, { turns: [] });

    await expect(
      runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot: empty })),
    ).resolves.toMatchObject({ status: "idempotent" });
    await database.d1
      .prepare("UPDATE lab_runs SET transcript_json = ? WHERE run_id = ?")
      .bind(JSON.stringify({ turns: [], providerMetadata: "pre-canonical-row" }), run.runId)
      .run();
    await expect(
      runLab(database.d1, persistLabRunTranscriptSnapshot({ runId: run.runId, snapshot: empty })),
    ).resolves.toMatchObject({ status: "idempotent", requestedMatches: true });
  });
});

describe("Runtime Transcript callback routes", () => {
  it("covers bounded delayed and retried Lab callback cases", async () => {
    const harness = await createCallbackHarness();
    const empty = await snapshot(0, { turns: [] });

    const first = await snapshot(1, {
      turns: [{ role: "participant", text: "The hallway track." }],
    });

    const firstWithProviderMetadata = {
      ...first,
      transcript: {
        turns: [
          {
            text: "The hallway track.",
            providerItemId: "item_ignored_by_canonical_identity",
            role: "participant",
          },
        ],
      },
    };

    const conflictingFirst = await snapshot(1, {
      turns: [{ role: "participant", text: "The keynote." }],
    });

    const latest = await snapshot(2, {
      turns: [
        { role: "participant", text: "The hallway track." },
        { role: "conversationAgent", text: "What made it useful?" },
      ],
    });

    const sealedConflict = await snapshot(3, {
      turns: [{ role: "participant", text: "Too late." }],
    });

    await expect(readReceipt(harness.transcript(firstWithProviderMetadata))).resolves.toEqual({
      by: "answered",
      version: 2,
      status: "stored",
    });
    await expect(readReceipt(harness.transcript(first))).resolves.toEqual({
      by: "answered",
      version: 2,
      status: "idempotent",
    });
    await expect(readReceipt(harness.transcript(conflictingFirst))).resolves.toEqual({
      by: 409,
      version: 2,
      status: "conflict",
    });
    await expect(readReceipt(harness.transcript(empty))).resolves.toEqual({
      by: "answered",
      version: 2,
      status: "stale",
    });
    await expect(readReceipt(harness.transcript(latest))).resolves.toEqual({
      by: "answered",
      version: 2,
      status: "stored",
    });

    const mismatchedCompletion = makeCompletion(harness.runId, first, 1_700_000_030_000);
    await expect(readReceipt(harness.completion(mismatchedCompletion))).resolves.toEqual({
      by: 503,
      version: 2,
      status: "snapshot_mismatch",
    });
    const completion = makeCompletion(harness.runId, latest, 1_700_000_030_000);
    await expect(readReceipt(harness.completion(completion))).resolves.toEqual({
      by: "answered",
      version: 2,
      status: "completed",
    });
    await expect(readReceipt(harness.transcript(latest))).resolves.toEqual({
      by: "answered",
      version: 2,
      status: "idempotent",
    });
    await expect(readReceipt(harness.transcript(sealedConflict))).resolves.toEqual({
      by: 409,
      version: 2,
      status: "sealed",
    });
    await expect(readReceipt(harness.completion(completion))).resolves.toEqual({
      by: "answered",
      version: 2,
      status: "idempotent",
    });
    await expect(
      readReceipt(harness.completion(makeCompletion(harness.runId, latest, 1_700_000_030_001))),
    ).resolves.toEqual({
      by: 409,
      version: 2,
      status: "completion_conflict",
    });
  });

  it("refuses a transcript callback in another version or without its snapshot, and a completion that is not a terminal result, storing nothing", async () => {
    const harness = await createCallbackHarness();
    const empty = await snapshot(0, { turns: [] });

    const rejected = await snapshot(1, {
      turns: [{ role: "participant", text: "Must not be stored." }],
    });

    const completion = makeCompletion(harness.runId, empty, 1_700_000_030_000);

    for (const version of [undefined, 1] as const) {
      const transcriptResponse = await harness.obsoleteTranscript(version, {
        turns: [{ role: "participant", text: "Must not be stored." }],
      });

      expect(transcriptResponse).toEqual({
        refused: { status: 400, error: "invalid_runtime_transcript_callback" },
      });

      const currentTranscriptResponse = await harness.unsupportedCurrentTranscript(
        version,
        rejected,
      );

      expect(currentTranscriptResponse).toEqual({
        refused: { status: 400, error: "invalid_runtime_transcript_callback" },
      });
    }

    for (const notATerminalResult of [
      { ...completion, outcome: "finished" },
      { ...completion, transcriptSnapshot: undefined },
      { ...completion, unexpected: true },
    ]) {
      const completionResponse = await harness.rawCompletion(notATerminalResult);
      expect(completionResponse).toEqual({
        refused: { status: 400, error: "invalid_runtime_completion_callback" },
      });
    }

    await expect(harness.state()).resolves.toMatchObject({
      transcript: { turns: [] },
      transcriptTurnCount: 0,
    });
    expect((await harness.state())?.endedAt).toBeUndefined();
    await expect(readReceipt(harness.transcript(empty))).resolves.toEqual({
      by: "answered",
      version: 2,
      status: "idempotent",
    });
    await expect(readReceipt(harness.completion(completion))).resolves.toEqual({
      by: "answered",
      version: 2,
      status: "completed",
    });
  });

  it("acknowledges a lost result plainly and stores it as a failure, and refuses it as a conflict once a completed result is stored", async () => {
    const lostRun = await createCallbackHarness();
    const said = await snapshot(1, { turns: [{ role: "participant", text: "Before the loss." }] });
    await expect(readReceipt(lostRun.transcript(said))).resolves.toMatchObject({ by: "answered" });

    const lost = {
      runId: lostRun.runId,
      outcome: "lost",
      endedAt: 1_700_000_030_000,
      runtimeUsage: { completeness: "incomplete", observations: [] },
      runtimeVersion: "runtime-version-test",
    };

    // Each delivery of the same result is acknowledged the same way.
    for (const _delivery of ["first", "repeat"])
      await expect(lostRun.rawCompletion(lost)).resolves.toEqual({ answered: { ok: true } });
    await expect(lostRun.state()).resolves.toMatchObject({
      outcome: "failed",
      endReason: "runtime_failed",
      endedAt: 1_700_000_030_000,
      transcriptTurnCount: 1,
      terminalResult: lost,
    });

    const deliveredRun = await createCallbackHarness();
    await expect(readReceipt(deliveredRun.transcript(said))).resolves.toMatchObject({
      by: "answered",
    });
    const completed = makeCompletion(deliveredRun.runId, said, 1_700_000_030_000);
    await expect(readReceipt(deliveredRun.completion(completed))).resolves.toMatchObject({
      by: "answered",
      status: "completed",
    });
    await expect(
      deliveredRun.rawCompletion({ ...lost, runId: deliveredRun.runId }),
    ).resolves.toEqual({ refused: { status: 409, error: "terminal_result_conflict" } });
    await expect(deliveredRun.state()).resolves.toMatchObject({ terminalResult: completed });
  });

  it("rejects current Lab callbacks for pre-current rows with nullable snapshot identity", async () => {
    const harness = await createCallbackHarness();

    const current = await snapshot(1, {
      turns: [{ role: "participant", text: "Must not initialize this row." }],
    });

    await harness.clearSnapshotIdentity();

    await expect(readReceipt(harness.transcript(current))).resolves.toEqual({
      by: 409,
      version: 2,
      status: "conflict",
    });
    await expect(
      readReceipt(harness.completion(makeCompletion(harness.runId, current, 1_700_000_030_000))),
    ).resolves.toEqual({
      by: 503,
      version: 2,
      status: "snapshot_mismatch",
    });
    await expect(harness.rawState()).resolves.toEqual({
      ended_at: null,
      terminal_result_json: null,
      transcript_digest: null,
      transcript_json: '{"turns":[]}',
      transcript_revision: null,
      transcript_turn_count: null,
    });
  });
});

async function snapshot(
  revision: number,
  transcript: RuntimeTranscript,
): Promise<RuntimeTranscriptSnapshot> {
  return createRuntimeTranscriptSnapshot(revision, transcript);
}

function makeCompletion(
  runId: string,
  snapshotValue: RuntimeTranscriptSnapshot,
  endedAt: number,
): CompletedResult {
  return {
    runId,
    outcome: "completed",
    reason: "participant_stopped",
    liveAt: endedAt - 10_000,
    endedAt,
    transcriptSnapshot: {
      revision: snapshotValue.revision,
      digest: snapshotValue.digest,
      turnCount: snapshotValue.turnCount,
    },
    transcriptCompleteness: "complete",
    transcriptIncompleteReasons: [],
    runtimeUsage: { completeness: "complete", observations: [] },
  };
}

type CallbackHarness = Readonly<{
  runId: string;
  transcript(snapshot: RuntimeTranscriptSnapshot | Json): Promise<DeliveryAnswer>;
  completion(completion: CompletedResult): Promise<DeliveryAnswer>;
  rawCompletion(body: Readonly<Record<string, unknown>>): Promise<DeliveryAnswer>;
  obsoleteTranscript(
    version: 1 | undefined,
    transcript: RuntimeTranscript,
  ): Promise<DeliveryAnswer>;
  unsupportedCurrentTranscript(
    version: 1 | undefined,
    snapshot: RuntimeTranscriptSnapshot,
  ): Promise<DeliveryAnswer>;
  clearSnapshotIdentity(): Promise<void>;
  rawState(): Promise<Readonly<Record<string, unknown>> | null>;
  state(): Promise<Readonly<{
    endedAt?: number;
    transcript: Readonly<{ turns: readonly unknown[] }>;
    transcriptTurnCount: number;
  }> | null>;
}>;

type ObsoleteTranscriptCallbackBody = Readonly<{
  type: typeof runtimeTranscriptUpdatedCallbackType;
  runId: string;
  transcript: RuntimeTranscript;
}>;

type CurrentTranscriptBodyWithoutVersion = Readonly<{
  type: typeof runtimeTranscriptUpdatedCallbackType;
  runId: string;
  snapshot: RuntimeTranscriptSnapshot;
}>;

async function createCallbackHarness(): Promise<CallbackHarness> {
  const database = createTestLabD1Database();
  labDatabases.push(database);
  const run = await runLab(database.d1, heldClock(1_700_000_000_000).provide(createLabRun()));

  return {
    runId: run.runId,
    transcript: (snapshotValue) =>
      labTranscript(
        {
          version: 2,
          type: runtimeTranscriptUpdatedCallbackType,
          runId: run.runId,
          snapshot: snapshotValue,
        },
        { LAB_DB: database.d1 },
      ),
    completion: (completion) =>
      labCompletion(completion, {
        LAB_DB: database.d1,
      }),
    rawCompletion: (body) =>
      labCompletion(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Lab decodes a completion where it stores it; the test sends one Runtime never would, which Lab refuses.
        body as never,
        { LAB_DB: database.d1 },
      ),
    obsoleteTranscript: (version, transcript) =>
      labTranscript(
        obsoleteCallbackBody(version, {
          type: runtimeTranscriptUpdatedCallbackType,
          runId: run.runId,
          transcript,
        }),
        { LAB_DB: database.d1 },
      ),
    unsupportedCurrentTranscript: (version, snapshotValue) =>
      labTranscript(
        unsupportedVersionBody(version, {
          type: runtimeTranscriptUpdatedCallbackType,
          runId: run.runId,
          snapshot: snapshotValue,
        }),
        { LAB_DB: database.d1 },
      ),
    clearSnapshotIdentity: async () => {
      await database.d1
        .prepare(
          `UPDATE lab_runs
           SET transcript_revision = NULL,
               transcript_digest = NULL,
               transcript_turn_count = NULL
           WHERE run_id = ?`,
        )
        .bind(run.runId)
        .run();
    },
    rawState: () =>
      database.d1
        .prepare(
          `SELECT
             ended_at,
             terminal_result_json,
             transcript_digest,
             transcript_json,
             transcript_revision,
             transcript_turn_count
           FROM lab_runs
           WHERE run_id = ?`,
        )
        .bind(run.runId)
        .first(),
    state: () => runLab(database.d1, getLabRun(run.runId)),
  };
}

function obsoleteCallbackBody(version: 1 | undefined, body: ObsoleteTranscriptCallbackBody) {
  if (version === undefined) return body;

  return { ...body, version };
}

function unsupportedVersionBody(version: 1 | undefined, body: CurrentTranscriptBodyWithoutVersion) {
  if (version === undefined) return body;

  return { ...body, version };
}

/** A receipt's version and status, the rest of it kept as Lab stored it. */
const decodeReceipt = Schema.decodeUnknownSync(
  loose({ version: Schema.Number, status: Schema.String }),
);

/**
 * A delivery's receipt as the tests compare it: how Lab answered (`answered`, or its refusal's
 * status), and the receipt's version and status.
 */
async function readReceipt(answerPromise: Promise<DeliveryAnswer>) {
  const answer = await answerPromise;

  const [by, receipt] =
    "answered" in answer
      ? ["answered" as const, answer.answered]
      : [answer.refused.status, answer.refused.receipt];

  const { version, status } = decodeReceipt(receipt);

  return { by, version, status };
}
