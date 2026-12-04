/**
 * The result in package 7's formats, built from the Record and the Lifecycle's times: the
 * transcript turns and their revision (`worker/shared/runtimeTranscriptSnapshot.ts`), and the
 * terminal result Lab and Product store (`src/browser/runtimeTerminalResult.ts`).
 *
 * - Turns: each transcript entry, in the Record's order, whose text holds more than whitespace,
 *   with its text as the provider gave it. Package 7 keeps provider-final text as given for the
 *   snapshot's digest and creates no turn for blank text (`asFinalTranscript` in
 *   `worker/providers/openaiRealtime/providerEvents.ts`). Since #1273 each turn also carries its
 *   step, its ids and its flags, and an interviewer turn its output tokens, which link its words to
 *   its records in the Run's diagnostic log; the result carries the Runtime's version.
 * - Revision: how many times the turns changed, one Record change at a time, as package 7 counts
 *   its transcript revisions (`observeTranscript` in `worker/runtime/conversationObserve.ts`).
 * - A Run that never went live failed to start: its result names only when it ended and its
 *   usage. One that went live completed, with the end reason, when the participant, the time
 *   limit or the interviewer ended it, and was interrupted otherwise, or when a provider failure
 *   ended its closing, as the Lifecycle's end says (D12, #1154).
 * - Completeness: incomplete for package 7's reasons, under its names (`incompleteReasons`).
 * - Warnings: none. They stay with the Runtime, in the controller state's completion
 *   (`outward.ts`) and the Run's diagnostics (D22).
 *
 * Piece: host
 * Implements: D12, D22, D29
 * Plan: ../../../docs/plans/runtime-target-design.md#delivery
 */
import type {
  RuntimeTerminalResult,
  RuntimeUsageAggregate,
  TranscriptIncompleteReason,
} from "../../shared/contracts/runtimeTerminalResult.ts";
import type {
  RuntimeTranscriptSnapshotRef,
  RuntimeTranscriptTurn,
} from "../../shared/runtimeTranscriptSnapshot.ts";
import { isCompletingReason } from "../lifecycle/endReasons.ts";
import type { LifecycleState } from "../lifecycle/lifecycle.ts";
import { createRecord, recordStep, type RecordInput, type RecordState } from "../record/record.ts";

/**
 * The Record's transcript as package 7's turns, each with its step, ids and flags (#1273): a
 * participant turn its commit and whether it was ignored, an interviewer turn its output, the
 * reply id and output tokens the execution reported for it, null while unknown, and whether it
 * was cut.
 */
export function transcriptTurns(record: RecordState): readonly RuntimeTranscriptTurn[] {
  return record.transcript.flatMap((entry): RuntimeTranscriptTurn[] => {
    if (entry.text.trim().length === 0) return [];

    if (entry.role === "participant")
      return [
        {
          role: "participant",
          text: entry.text,
          step: entry.step,
          commitId: entry.commitId,
          ignored: entry.ignored,
        },
      ];
    const reply = record.replies.find(({ outputId }) => outputId === entry.outputId);

    return [
      {
        role: "conversationAgent",
        text: entry.text,
        step: entry.step,
        outputId: entry.outputId,
        replyId: reply?.replyId ?? null,
        cut: entry.cut,
        outputTokens: reply?.outputTokens ?? null,
      },
    ];
  });
}

/**
 * What package 7 tells of the transcript that the Record does not: its revision. It follows the
 * Record's changes as they were filed, so a Record rebuilt from its stored changes tells the same.
 */
export type TranscriptLedger = Readonly<{ revision: number }>;

export const emptyLedger: TranscriptLedger = { revision: 0 };

/** The ledger after one Record change: one revision more when it altered the turns. */
export function nextLedger(
  ledger: TranscriptLedger,
  before: RecordState,
  after: RecordState,
  change: RecordInput | null,
): TranscriptLedger {
  if (before === after || change === null) return ledger;
  const turns = (record: RecordState) => JSON.stringify(transcriptTurns(record));

  return turns(before) === turns(after) ? ledger : { revision: ledger.revision + 1 };
}

/** The ledger of a Record rebuilt from its stored changes, followed as they were filed. */
export function ledgerOf(changes: readonly RecordInput[]): TranscriptLedger {
  let record = createRecord();
  let ledger = emptyLedger;

  for (const change of changes) {
    const next = recordStep(record, change);
    ledger = nextLedger(ledger, record, next, change);
    record = next;
  }

  return ledger;
}

/**
 * The usage with each entry's fields in one order, whether the Record was kept in memory or
 * rebuilt from storage, so the same frozen result always serializes to the same request and a
 * receiver comparing it finds it identical.
 */
function canonicalUsage(usage: RuntimeUsageAggregate): RuntimeUsageAggregate {
  return {
    completeness: usage.completeness,
    observations: usage.observations.map((entry) => ({
      componentRole: entry.componentRole,
      provider: entry.provider,
      model: entry.model,
      measure: entry.measure,
      unit: entry.unit,
      quantity: entry.quantity,
    })),
  };
}

/**
 * Why the transcript is incomplete, under package 7's names and in its order
 * (`readTranscriptIncompleteReasons` in `worker/runtime/conversationObserve.ts`); none when it is
 * complete.
 *
 * - `conversation_evidence_gap`: a restart during the closing left it uncertain what was said
 *   (`closing_recovery_uncertain`), as package 7 marks the gap with that limitation; or a restart
 *   lost an interviewer output that had produced words before the Record had its text (decided
 *   on #1148; package 7 gives this reason on Realtime, with the reply's item pending).
 * - A participant commit with no words, in commit order: pending until its transcription comes
 *   back, failed once it came back with none (`observeTranscriptProof`).
 * - `final_input_unresolved`: settling the last answer did not come out, there was input to
 *   settle, and no commit holds it (`hasUnresolvedInputBufferProof`). A commit holds it when the
 *   settlement names one; when the Lifecycle gave up on the settlement itself, lost with the
 *   session or at Ending's cutoff, when a commit still waits for its words.
 */
export function incompleteReasons(
  lifecycle: LifecycleState,
  record: RecordState,
): readonly TranscriptIncompleteReason[] {
  const gap: readonly TranscriptIncompleteReason[] =
    record.warnings.includes("closing_recovery_uncertain") || record.lostOutputs.length > 0
      ? [{ kind: "conversation_evidence_gap" }]
      : [];

  const items = record.transcript.flatMap((entry): TranscriptIncompleteReason[] =>
    entry.role !== "participant" || entry.text.trim().length > 0
      ? []
      : [
          {
            kind: record.transcribed.includes(entry.commitId)
              ? "eligible_transcript_item_failed"
              : "eligible_transcript_item_pending",
            itemId: entry.commitId,
            role: "participant",
          },
        ],
  );

  const input = record.finalInput;

  const unresolved =
    input === null
      ? lifecycle.attempts.some(
          (attempt) => attempt.operation === "settle_last_answer" && attempt.status === "failed",
        ) && !items.some(({ kind }) => kind === "eligible_transcript_item_pending")
      : input.outcome !== "done" &&
        input.settlement !== "nothing_to_settle" &&
        input.commitId === null;

  return unresolved ? [...gap, ...items, { kind: "final_input_unresolved" }] : [...gap, ...items];
}

/**
 * The frozen result in package 7's terminal format, with the snapshot its transcript was
 * delivered as and the version of the Runtime that accepted the Run, null when the platform
 * named none (#1273); null while the Record has not frozen. The version is the one the Start
 * kept, so every attempt sends the same result, even from a Runtime deployed since.
 */
export function terminalResult(
  runId: string,
  lifecycle: LifecycleState,
  record: RecordState,
  snapshot: RuntimeTranscriptSnapshotRef,
  runtimeVersion: string | null,
): RuntimeTerminalResult | null {
  const result = record.result;
  const endedAt = lifecycle.endingAt ?? lifecycle.delivery?.frozenAt ?? null;

  if (result === null || endedAt === null) return null;

  if (lifecycle.liveAt === null)
    return {
      runId,
      outcome: "failed_to_start",
      endedAt,
      runtimeUsage: canonicalUsage(result.usage),
      runtimeVersion,
    };
  const reasons = incompleteReasons(lifecycle, record);

  const live = {
    runId,
    liveAt: lifecycle.liveAt,
    endedAt: Math.max(endedAt, lifecycle.liveAt),
    transcriptSnapshot: snapshot,
    transcriptCompleteness: reasons.length === 0 ? ("complete" as const) : ("incomplete" as const),
    transcriptIncompleteReasons: reasons,
    runtimeUsage: canonicalUsage(result.usage),
    runtimeVersion,
  };

  const reason = result.endReason;

  return lifecycle.end?.interrupted === false && isCompletingReason(reason)
    ? { ...live, outcome: "completed", reason }
    : { ...live, outcome: "interrupted" };
}
