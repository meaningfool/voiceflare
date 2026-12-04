/**
 * The delivered result: it keeps Product's contract of one outcome and one end reason from the
 * existing list (D12), and carries the warnings (D22), the transcript filed by step and the usage,
 * in package 7's `runtimeUsage` format (D29). Its warnings stay with the Runtime: the terminal
 * result sent to Lab and Product leaves them out (`../host/result.ts`). A participant commit
 * whose text never arrived is left out: its absence is what the warnings describe. It is frozen
 * from the Record once and never reopened.
 *
 * Piece: record
 * Implements: D12, D29
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */
import type {
  RuntimeEndReason,
  ResultWarning,
  RuntimeTerminalOutcome,
} from "../../shared/runtimeControllerCallback.ts";
import type { RecordState, TranscriptEntry } from "./record.ts";
import { sealUsage, type RuntimeUsageAggregate } from "./usage.ts";

export type DeliveredResult = Readonly<{
  outcome: RuntimeTerminalOutcome;
  endReason: RuntimeEndReason;
  warnings: readonly ResultWarning[];
  transcript: readonly TranscriptEntry[];
  usage: RuntimeUsageAggregate;
}>;

export function freezeResult(
  record: RecordState,
  ended: Readonly<{ reason: RuntimeEndReason; outcome: RuntimeTerminalOutcome }>,
): DeliveredResult {
  return {
    outcome: ended.outcome,
    endReason: ended.reason,
    warnings: record.warnings,
    transcript: record.transcript.filter(
      (entry) => entry.role === "interviewer" || entry.text !== "",
    ),
    usage: sealUsage(record.usage),
  };
}
