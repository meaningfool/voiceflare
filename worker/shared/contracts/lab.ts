// Lab's RPC interface for Runtime (#1328): the deliveries a local Runtime makes for a Lab Run.
// Runtime binds Lab with `bindWorker`, so the binding grants every method here, and each is a
// delivery of Runtime's: its admission of a Run, the Run's readiness, a transcript revision and the
// terminal result. Lab calls Runtime back over Runtime's own methods
// (worker/shared/contracts/runtime.ts).
//
// Each method's argument is the delivery itself, typed, as Runtime's delivery makes it
// (`worker/runtime-core/host/delivery.ts`); Lab decodes it with the callback's contract where it
// stores it. A receipt is the method's value. A refusal crosses as `LabRefused`, by its `_tag`,
// with the status Runtime's delivery reads it by (`worker/runtime-core/host/delivery.ts`): a retryable
// status (408, 429, 5xx) is temporary, any other permanent; it carries the receipt Lab stored when
// it has one. A call Lab did not answer fails Runtime's stub with `RpcCallError`, which its
// delivery treats as a transport failure.
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";

import type { RuntimeTranscriptUpdatedCallback } from "../runtimeControllerCallback.ts";
import type { ApplicationStartupDisposition } from "./applicationStartup.ts";
import type { RuntimeTerminalResult } from "./runtimeTerminalResult.ts";

/** Lab's admission of a Run it holds. */
export type RunAdmission = Readonly<{ runId: string; authorized: true }>;

/** The snapshot Lab stored, as its version 2 receipt names it. */
type StoredSnapshot = Readonly<{ revision: number; digest: string; turnCount: number }>;

/** Lab's version 2 receipt for a transcript or a terminal result. */
export type LabReceipt = Readonly<{
  version: 2;
  status: string;
  storedSnapshot: StoredSnapshot | null;
  requestedMatches: boolean;
}>;

/**
 * Lab's acknowledgement of a terminal result that carries no transcript: a failed start's, or a
 * lost Run's.
 */
export type FailedStartAcknowledgement = Readonly<{ ok: true }>;

/**
 * Lab's refusal of a delivery: the status Runtime's delivery classifies it by, Lab's error code,
 * and the receipt Lab stored when it refuses one that contradicts it.
 */
export class LabRefused extends Data.TaggedError("LabRefused")<{
  readonly status: number;
  readonly error?: string;
  readonly receipt?: LabReceipt;
}> {}

/** Runtime's readiness callback: the Run went live at `liveAt`. */
export type RuntimeReadinessCallback = Readonly<{ runId: string; liveAt: number }>;

type Answer<Value> = Effect.Effect<Value, LabRefused>;

/** Lab's methods for Runtime, one per delivery. */
export type LabMethods = {
  /** Whether Lab holds the Run, before Runtime accepts its Start; read-only. */
  confirmRun: (runId: string) => Answer<RunAdmission>;
  /** The Run went live, as its readiness callback: Lab decides its start. */
  reportReadiness: (callback: RuntimeReadinessCallback) => Answer<ApplicationStartupDisposition>;
  /** A transcript revision, as Runtime's version 2 snapshot callback. */
  recordTranscript: (callback: RuntimeTranscriptUpdatedCallback) => Answer<LabReceipt>;
  /** The Run's terminal result, a failed start and a lost Run included. */
  completeRun: (result: RuntimeTerminalResult) => Answer<LabReceipt | FailedStartAcknowledgement>;
};
