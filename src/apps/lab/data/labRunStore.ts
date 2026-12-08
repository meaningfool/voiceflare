import { Effect } from "effect";
import { findInLab, requestLab, type LabFetch } from "./labApiClient";
import type { TranscriptTurn } from "../../../shared/browser/transcript";
import type { RuntimeTerminalResult } from "../../../browser/runtimeTerminalResult";
import type {
  LabRunDetail as LabRunDetailSchema,
  LabRunEndOutcome as LabRunEndOutcomeSchema,
  LabRunEndReason as LabRunEndReasonSchema,
  LabRunListItem as LabRunListItemSchema,
} from "../../../../worker/shared/contracts/labApi.ts";

type LabRunEndOutcome = typeof LabRunEndOutcomeSchema.Type;

export type LabRunEndReason = typeof LabRunEndReasonSchema.Type;

export type LabRunListItem = {
  runId: string;
  startedAt: number;
  endedAt?: number;
  outcome?: LabRunEndOutcome;
  endReason?: LabRunEndReason;
  transcriptTurnCount: number;
};

/** A saved turn as the Lab reads it: an interviewer turn may carry its output tokens. */
type LabTranscriptTurn = TranscriptTurn & { outputTokens?: number | null };

export type LabRunDetail = LabRunListItem & {
  transcript: { turns: LabTranscriptTurn[] };
  terminalResult?: RuntimeTerminalResult;
  executionModel?: string;
  maxOutputTokens?: number | "inf";
};

export type LabRunStore = {
  recordSetupFailureEnd: (request: { runId: string; endedAt: number }) => Promise<void>;
  listLabRuns: () => Promise<LabRunListItem[]>;
  getLabRun: (runId: string) => Promise<LabRunDetail | null>;
};

export type WorkerLabRunStoreOptions = {
  fetchImpl?: LabFetch | undefined;
  /** Aborting it interrupts the store's calls, which then reject with its reason. */
  signal?: AbortSignal | undefined;
};

export function createWorkerLabRunStore(
  labWorkerUrl: string,
  options: WorkerLabRunStoreOptions = {},
): LabRunStore {
  return {
    async recordSetupFailureEnd(request) {
      await requestLab(
        labWorkerUrl,
        "PATCH /_api/runs/:runId/setup-failure",
        (lab) =>
          lab.storage.recordSetupFailure({
            params: { runId: request.runId },
            payload: { endedAt: request.endedAt },
          }),
        options,
      );
    },

    async listLabRuns() {
      return await requestLab(
        labWorkerUrl,
        "GET /_api/runs",
        (lab) => Effect.map(lab.storage.listRuns(), (runs) => runs.map(toLabRunListItem)),
        options,
      );
    },

    async getLabRun(runId) {
      return await findInLab(
        labWorkerUrl,
        "GET /_api/runs/:runId",
        (lab) => Effect.map(lab.storage.getRun({ params: { runId } }), toLabRunDetail),
        options,
      );
    },
  };
}

/**
 * A stored Run as the Lab shows it: each turn's words and step, whether a participant's words
 * were ignored or an interviewer's reply cut, and an interviewer turn's output tokens.
 */
function toLabRunDetail(value: typeof LabRunDetailSchema.Type): LabRunDetail {
  const detail: LabRunDetail = {
    ...toLabRunListItem(value),
    transcript: { turns: value.transcript.turns.map(toLabTranscriptTurn) },
  };

  if (value.terminalResult !== undefined) detail.terminalResult = value.terminalResult;

  if (value.executionModel !== undefined) detail.executionModel = value.executionModel;

  if (value.maxOutputTokens !== undefined) detail.maxOutputTokens = value.maxOutputTokens;

  return detail;
}

function toLabTranscriptTurn(
  turn: (typeof LabRunDetailSchema.Type)["transcript"]["turns"][number],
): LabTranscriptTurn {
  if ("ignored" in turn)
    return { role: turn.role, text: turn.text, step: turn.step, ignored: turn.ignored };

  if ("cut" in turn)
    return {
      role: turn.role,
      text: turn.text,
      step: turn.step,
      cut: turn.cut,
      outputTokens: turn.outputTokens,
    };

  return { role: turn.role, text: turn.text };
}

function toLabRunListItem(value: typeof LabRunListItemSchema.Type): LabRunListItem {
  const item: LabRunListItem = {
    runId: value.runId,
    startedAt: value.startedAt,
    transcriptTurnCount: value.transcriptTurnCount,
  };

  if (value.endedAt !== undefined) item.endedAt = value.endedAt;

  if (value.outcome !== undefined) item.outcome = value.outcome;

  if (value.endReason !== undefined) item.endReason = value.endReason;

  return item;
}

/** Read persisted evidence independently of the browser participation lifetime. */
export async function readLabOutcome({
  endpointBaseUrl,
  runId,
  timeoutMs,
  signal,
  fetchImpl,
}: {
  endpointBaseUrl: string;
  runId: string;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl?: LabFetch;
}): Promise<LabRunDetail | null> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);

  const requestSignal =
    signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);

  requestSignal.throwIfAborted();

  // Aborting the signal interrupts the read, which then rejects with the signal's reason.
  return await createWorkerLabRunStore(endpointBaseUrl, {
    fetchImpl,
    signal: requestSignal,
  }).getLabRun(runId);
}
