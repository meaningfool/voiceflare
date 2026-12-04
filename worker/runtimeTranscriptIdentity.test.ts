import { runLab } from "./lab/testing/labDatabase.ts";
import type { Json } from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";

import {
  createLabRun,
  getLabRun,
  persistLabRunTranscriptSnapshot,
} from "./lab/persistence/labD1.ts";
import type { DeliveryAnswer } from "./runtime/testing/deliveryAnswer.ts";
import { labCompletion, labTranscript } from "./lab/testing/labWorker.ts";
import {
  runtimeTranscriptUpdatedCallbackType,
  type RuntimeTranscript,
} from "./shared/runtimeControllerCallback.ts";
import type { CompletedResult } from "./shared/contracts/runtimeTerminalResult.ts";
import {
  createRuntimeTranscriptSnapshot,
  type RuntimeTranscriptSnapshot,
} from "./shared/runtimeTranscriptSnapshot.ts";
import { createTestLabD1Database, type TestD1DatabaseHandle } from "./shared/testing/d1.ts";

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
    const run = await runLab(database.d1, createLabRun({ now: () => 1_700_000_000_000 }));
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

    await expectReceipt(harness.transcript(firstWithProviderMetadata), "answered", "stored");
    await expectReceipt(harness.transcript(first), "answered", "idempotent");
    await expectReceipt(harness.transcript(conflictingFirst), 409, "conflict");
    await expectReceipt(harness.transcript(empty), "answered", "stale");
    await expectReceipt(harness.transcript(latest), "answered", "stored");

    const mismatchedCompletion = makeCompletion(harness.runId, first, 1_700_000_030_000);
    await expectReceipt(harness.completion(mismatchedCompletion), 503, "snapshot_mismatch");
    const completion = makeCompletion(harness.runId, latest, 1_700_000_030_000);
    await expectReceipt(harness.completion(completion), "answered", "completed");
    await expectReceipt(harness.transcript(latest), "answered", "idempotent");
    await expectReceipt(harness.transcript(sealedConflict), 409, "sealed");
    await expectReceipt(harness.completion(completion), "answered", "idempotent");
    await expectReceipt(
      harness.completion(makeCompletion(harness.runId, latest, 1_700_000_030_001)),
      409,
      "completion_conflict",
    );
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
    await expectReceipt(harness.transcript(empty), "answered", "idempotent");
    await expectReceipt(harness.completion(completion), "answered", "completed");
  });

  it("rejects current Lab callbacks for pre-current rows with nullable snapshot identity", async () => {
    const harness = await createCallbackHarness();

    const current = await snapshot(1, {
      turns: [{ role: "participant", text: "Must not initialize this row." }],
    });

    await harness.clearSnapshotIdentity();

    await expectReceipt(harness.transcript(current), 409, "conflict");
    await expectReceipt(
      harness.completion(makeCompletion(harness.runId, current, 1_700_000_030_000)),
      503,
      "snapshot_mismatch",
    );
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
  const run = await runLab(database.d1, createLabRun({ now: () => 1_700_000_000_000 }));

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

/** A delivery's receipt: answered, or refused with the status `answer` names. */
async function expectReceipt(
  answerPromise: Promise<DeliveryAnswer>,
  answer: "answered" | number,
  expectedStatus: string,
): Promise<void> {
  const receipt = { version: 2, status: expectedStatus };

  expect(await answerPromise).toMatchObject(
    answer === "answered" ? { answered: receipt } : { refused: { status: answer, receipt } },
  );
}
