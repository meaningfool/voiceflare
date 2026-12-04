/**
 * One summary of what a Run cost in saves, recorded once, when its result froze, as the
 * `interview.run_summary` diagnostic: the passes it ran, the driver messages they took in, the
 * saves the store made and their bytes, the alarm requests, and the gap between consecutive
 * commands of each Realtime procedure, with the saves made in between, and apart from those saves,
 * what the Run's diagnostic log wrote (`diagnosticLog.ts`): its rows, its failed writes and the
 * records it dropped past its ceiling. As the end of the Run, it also carries the fragments of
 * provider messages that arrived and never closed, which no other record carries
 * (`diagnosticCatalog.ts`). It is a diagnostic like every other: none of it is Run
 * state (D15). The voice suite turns it into evidence (`tests/voice-interview/save-cost.ts`) to
 * compare the runtime's saves with package 7's (D13).
 *
 * Piece: host
 * Implements: D13, D15
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */

/** What the store saved for the Run: its writes, their bytes and the largest. */
type Saved = Readonly<{ saves: number; bytes: number; largest: number }>;

/** What the diagnostic log wrote, as it tells it (`LogTally` in `diagnosticLog.ts`). */
type Logged = Readonly<{ rowsWritten: number; failedWrites: number; droppedRecords: number }>;

/** The most procedure gaps one summary lists, so its payload stays far below 4,000 bytes. */
const listedGaps = 32;

/** The gap between two consecutive commands of one procedure, and the saves made in between. */
export type ProcedureGap = Readonly<{ procedure: string; gapMs: number; saves: number }>;

/** One provider message whose fragments arrived and which never closed, as its execution counts it. */
type Unclosed = Readonly<{
  providerEventType: string;
  itemId?: string | undefined;
  responseId?: string | undefined;
  firstFragmentAt: number;
  fragmentCount: number;
}>;

/** The summary's payload, as the catalog declares `interview.run_summary` (`diagnosticCatalog.ts`). */
export type RunSummaryPayload = Readonly<{
  passes: number;
  /** Driver messages the passes took into the inbox. */
  driverMessages: number;
  saves: number;
  savedBytes: number;
  largestSave: number;
  alarmRequests: number;
  /** Every procedure gap the Run had; `procedureGaps` lists the first of them. */
  procedureGapCount: number;
  procedureGaps: ProcedureGap[];
  /** The diagnostic log's rows when the summary was recorded, apart from the saves above. */
  diagnosticLog: Logged;
  /** Present only when some never closed. */
  unclosedFragments?: Unclosed[];
}>;

export type RunSummary = Readonly<{
  /** Driver messages went into the inbox. */
  took(driverMessages: number): void;
  /** One pass ran. */
  pass(): void;
  /** A procedure's command went out at `at`, after the store had made `saves` saves. */
  procedureCommand(procedure: string, at: number, saves: number): void;
  payload(
    saved: Saved,
    alarmRequests: number,
    diagnosticLog: Logged,
    unclosed: readonly Unclosed[],
  ): RunSummaryPayload;
}>;

export function createRunSummary(): RunSummary {
  let passes = 0;
  let driverMessages = 0;
  let procedureGapCount = 0;
  const gaps: ProcedureGap[] = [];
  const lastCommand = new Map<string, Readonly<{ at: number; saves: number }>>();

  return {
    took(taken) {
      driverMessages += taken;
    },
    pass() {
      passes += 1;
    },
    procedureCommand(procedure, at, saves) {
      const last = lastCommand.get(procedure);
      lastCommand.set(procedure, { at, saves });

      if (last === undefined) return;
      procedureGapCount += 1;

      if (gaps.length < listedGaps)
        gaps.push({ procedure, gapMs: at - last.at, saves: saves - last.saves });
    },
    payload(saved, alarmRequests, diagnosticLog, unclosed) {
      const summary: RunSummaryPayload = {
        passes,
        driverMessages,
        saves: saved.saves,
        savedBytes: saved.bytes,
        largestSave: saved.largest,
        alarmRequests,
        procedureGapCount,
        procedureGaps: [...gaps],
        diagnosticLog,
      };

      return unclosed.length === 0 ? summary : { ...summary, unclosedFragments: [...unclosed] };
    },
  };
}
