/**
 * One summary of what a Run cost in saves, recorded once, when its result froze, as the
 * `run.summary` diagnostic: the passes it ran, the driver messages they took in, the
 * saves the store made, their bytes and the SQLite rows they wrote, the alarm requests, and the gap
 * between consecutive commands of each Realtime procedure, with the saves made in between, and,
 * apart from those saves, what became of the Run's diagnostic records (`diagnosticLog.ts`): those
 * emitted, those whose emission failed and those dropped past the log's own limit. It counts from the
 * object's last wake: a restart loses the counts before it. As the end of the Run, it also carries
 * the fragments of provider messages that arrived and never closed, which no other record carries
 * (`diagnosticCatalog.ts`). It is a diagnostic like every other: none of it is Run state.
 *
 * Piece: host
 * Implements: none
 */

/** What the store saved for the Run: its writes, their bytes, the largest and their rows. */
type Saved = Readonly<{ saves: number; bytes: number; largest: number; rowsWritten: number }>;

/** What became of the Run's records, as its log tells it (`LogTally` in `diagnosticLog.ts`). */
type Logged = Readonly<{ emittedRecords: number; failedEmissions: number; droppedRecords: number }>;

/** The most procedure gaps one summary lists, so its payload stays far below 4,000 bytes. */
const listedGaps = 32;

/** The gap between two consecutive commands of one procedure, and the saves made in between. */
type ProcedureGap = Readonly<{ procedure: string; gapMs: number; saves: number }>;

/** One provider message whose fragments arrived and which never closed, as its execution counts it. */
type Unclosed = Readonly<{
  providerEventType: string;
  itemId?: string | undefined;
  responseId?: string | undefined;
  firstFragmentAt: number;
  fragmentCount: number;
}>;

/** The summary's payload, as the catalog declares `run.summary` (`diagnosticCatalog.ts`). */
type RunSummaryPayload = Readonly<{
  passes: number;
  /** Driver messages the passes took into the inbox. */
  driverMessages: number;
  saves: number;
  savedBytes: number;
  largestSave: number;
  /** The SQLite rows the saves wrote. */
  sqlRowsWritten: number;
  alarmRequests: number;
  /** Every procedure gap the Run had; `procedureGaps` lists the first of them. */
  procedureGapCount: number;
  procedureGaps: ProcedureGap[];
  /** What became of the records before the summary, apart from the saves above. */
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
        sqlRowsWritten: saved.rowsWritten,
        alarmRequests,
        procedureGapCount,
        procedureGaps: [...gaps],
        diagnosticLog,
      };

      return unclosed.length === 0 ? summary : { ...summary, unclosedFragments: [...unclosed] };
    },
  };
}
