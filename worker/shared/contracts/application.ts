// The application's RPC interface for Runtime: the deliveries a Runtime makes to the one
// application it is bound to (1:1). Each Runtime Worker binds its application in its entry
// (worker/runtime.dev.ts binds Lab), so the binding grants every method here, and each is a delivery of
// Runtime's: its admission of a Run, the Run's readiness, a transcript revision and the terminal
// result. The application calls Runtime over Runtime's own methods
// (worker/shared/contracts/runtime.ts).
//
// Each method's argument is the delivery itself, typed, as Runtime's delivery makes it
// (`worker/runtime-core/host/delivery.ts`); the application decodes it with the callback's contract
// where it stores it. A receipt is the method's value. A refusal crosses as `ApplicationRefused`,
// by its `_tag`, with the status Runtime's delivery reads it by
// (`worker/runtime-core/host/delivery.ts`): a retryable status (408, 429, 5xx) is temporary, any
// other permanent; it carries the receipt the application stored when it has one. A call the
// application did not answer fails Runtime's stub with `RpcCallError`, which its delivery treats as
// a transport failure.
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";

import type { RuntimeTranscriptUpdatedCallback } from "../runtimeControllerCallback.ts";
import type { ApplicationStartupDisposition } from "./applicationStartup.ts";
import type { RuntimeTerminalResult } from "./runtimeTerminalResult.ts";

/** The application's admission of a Run it holds. */
export type RunAdmission = Readonly<{ runId: string; authorized: true }>;

/** The snapshot the application stored, as its version 2 receipt names it. */
type StoredSnapshot = Readonly<{ revision: number; digest: string; turnCount: number }>;

/** The application's version 2 receipt for a transcript or a terminal result. */
export type ApplicationReceipt = Readonly<{
  version: 2;
  status: string;
  storedSnapshot: StoredSnapshot | null;
  requestedMatches: boolean;
}>;

/**
 * The application's acknowledgement of a terminal result that carries no transcript: a failed
 * start's, or a lost Run's.
 */
export type FailedStartAcknowledgement = Readonly<{ ok: true }>;

/**
 * The application's refusal of a delivery: the status Runtime's delivery classifies it by, the
 * application's error code when it names one, and the receipt it stored when it refuses one that
 * contradicts it.
 */
export class ApplicationRefused extends Data.TaggedError("ApplicationRefused")<{
  readonly status: number;
  readonly error?: string;
  readonly receipt?: ApplicationReceipt;
}> {}

/**
 * Whether a refusal's status is temporary, so the delivery may be tried again: 408, 429 and 5xx.
 * Any other status is permanent. Runtime's deliveries read every refusal by this one rule.
 */
export const isTemporaryRefusal = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

/** Runtime's readiness callback: the Run went live at `liveAt`. */
export type RuntimeReadinessCallback = Readonly<{ runId: string; liveAt: number }>;

type Answer<Value> = Effect.Effect<Value, ApplicationRefused>;

/** The application's methods for Runtime, one per delivery. */
export type ApplicationMethods = {
  /** Whether the application holds the Run, before Runtime accepts its Start; read-only. */
  confirmRun: (runId: string) => Answer<RunAdmission>;
  /** The Run went live, as its readiness callback: the application decides its start. */
  reportReadiness: (callback: RuntimeReadinessCallback) => Answer<ApplicationStartupDisposition>;
  /** A transcript revision, as Runtime's version 2 snapshot callback. */
  recordTranscript: (callback: RuntimeTranscriptUpdatedCallback) => Answer<ApplicationReceipt>;
  /** The Run's terminal result, a failed start and a lost Run included. */
  completeRun: (
    result: RuntimeTerminalResult,
  ) => Answer<ApplicationReceipt | FailedStartAcknowledgement>;
};
