/**
 * The deliveries every application Runtime delivers to answers, over the RPC methods of the
 * Worker Runtime binds for it (`worker/runtimeApplicationDelivery.ts`): typed values both ways,
 * with the application's refusal and a call it never answered as typed failures. No deadline
 * crosses a call: Runtime's delivery bounds its own wait (`worker/runtime-core/host/delivery.ts`).
 */
import { Data, type Effect } from "effect";
import type { ApplicationStartupDisposition } from "../shared/contracts/applicationStartup.ts";
import type {
  FailedStartAcknowledgement,
  LabReceipt,
  RunAdmission,
  RuntimeReadinessCallback,
} from "../shared/contracts/lab.ts";
import type { RuntimeTerminalResult } from "../shared/contracts/runtimeTerminalResult.ts";
import type {
  CompletionReceipt,
  RuntimeTranscriptUpdatedCallback,
  SnapshotReceipt,
} from "../shared/runtimeControllerCallback.ts";

/**
 * The application refused the delivery, with the status Runtime's delivery classifies it by and
 * its error code when it named one.
 */
export class ApplicationRefused extends Data.TaggedError("ApplicationRefused")<{
  readonly status: number;
  readonly error?: string;
}> {}

/**
 * The application gave no answer: the call failed as the platform raised it, or the delivery had
 * nowhere to go. The cause is what Runtime's delivery classifies
 * (`worker/runtime-core/host/delivery.ts`).
 */
export class ApplicationUnanswered extends Data.TaggedError("ApplicationUnanswered")<{
  readonly cause: unknown;
}> {}

type Delivered<Value> = Effect.Effect<Value, ApplicationRefused | ApplicationUnanswered>;

/** A version 2 receipt, as an application writes it. */
type ApplicationReceipt = SnapshotReceipt | CompletionReceipt | LabReceipt;

/** One application's deliveries, as Runtime's Run controller calls them. */
export type ApplicationCallbacks = Readonly<{
  /** Confirms before setup acceptance that the application holds the Run. */
  confirmRun(runId: string): Delivered<RunAdmission>;
  reportReadiness(callback: RuntimeReadinessCallback): Delivered<ApplicationStartupDisposition>;
  recordTranscript(callback: RuntimeTranscriptUpdatedCallback): Delivered<ApplicationReceipt>;
  /** Every terminal result, a failed start and a lost Run included. */
  completeRun(
    result: RuntimeTerminalResult,
  ): Delivered<ApplicationReceipt | FailedStartAcknowledgement>;
}>;

/** A delivery that carries one of a Run's messages to its application. */
export type ApplicationCallback = Exclude<keyof ApplicationCallbacks, "confirmRun">;

/** What each delivery carries. */
export type ApplicationDelivery<Callback extends ApplicationCallback> = Parameters<
  ApplicationCallbacks[Callback]
>[0];

/** What the application answers each delivery with. */
export type ApplicationAnswer<Callback extends ApplicationCallback> = Effect.Success<
  ReturnType<ApplicationCallbacks[Callback]>
>;
