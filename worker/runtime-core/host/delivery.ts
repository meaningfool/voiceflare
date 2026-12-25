/**
 * One delivery attempt of the frozen result, over the host's delivery transport
 * (`createRuntimeHostDelivery`, the applications' RPC methods), in the callback formats and with
 * the receipt rules of the delivery contract:
 *
 * - The transcript goes first, as the version 2 snapshot callback, then the result: the
 *   terminal result for a Run that went live, or one that cannot vouch it did, failed-start or
 *   lost, which carries no transcript. Both go to the Start's delivery target, to its
 *   `recordTranscript` and `completeRun` methods (`ApplicationCallbacks`, #1104): a Run with a
 *   target receives every delivery, and one without receives none. The attempt is bounded as a whole by one deadline,
 *   which bounds Runtime's wait: no deadline crosses an RPC call. The same frozen result always
 *   makes the same deliveries, so a receiver that already stored it answers that nothing changed.
 * - A receipt delivers when the receiver says it stored exactly that snapshot or result. A
 *   refusal it would give again (a refusal's status, a contradictory or invalid receipt) is
 *   permanent; a retryable status (408, 429, 5xx), the deadline and a
 *   transport failure are temporary.
 * - A transport failure is classified from the properties Cloudflare sets where it sets them:
 *   `overloaded` is temporary, so the receiver is retried within the limit (decided on
 *   2026-11-06), and `retryable: false` is permanent. On workerd a receiver's exception crosses a
 *   service binding with `remote` and with its own properties, and nothing sets `retryable`, so
 *   such a failure counts as temporary.
 * - A live transcript revision goes out the same way, best effort: its outcome changes nothing.
 * - What an attempt that failed came to is one of Runtime's own codes (`deliveryFailureCode`),
 *   never a receiver's words: an exception's message, or a receipt's status Runtime does not know,
 *   may echo what the receiver refused, a transcript included, and the code goes to the Run's
 *   log (#230).
 *
 * Piece: host
 * Implements: none
 * I/O: the host's delivery transport.
 */
import { Data, Effect, Option, Schema } from "effect";
import type { ApplicationAnswer, ApplicationDelivery } from "../../runtime/applicationCallbacks.ts";
import type { RuntimeDelivery } from "../../runtime/runtimeDelivery.ts";
import { isTemporaryRefusal } from "../../shared/contracts/application.ts";
import type { RuntimeDeliveryTarget } from "../../shared/contracts/runtimeDelivery.ts";
import type { RuntimeTerminalResult } from "../../shared/contracts/runtimeTerminalResult.ts";
import { untilDeadline } from "../../shared/deadline.ts";
import { closedStruct } from "../../shared/structs.ts";
import {
  runtimeTranscriptUpdatedCallbackType,
  type RuntimeTranscriptUpdatedCallback,
} from "../../shared/runtimeControllerCallback.ts";
import type {
  RuntimeTranscriptSnapshot,
  RuntimeTranscriptSnapshotRef,
} from "../../shared/runtimeTranscriptSnapshot.ts";
import type { DeliveryOutcome } from "../lifecycle/lifecycle.ts";

/**
 * The receipt statuses a receiver may answer that Runtime names in its codes, as `callback_<status>`:
 * those the delivery contract's receivers answer, Lab's (`worker/lab/`) among them. Any other status
 * is named `callback_invalid_receipt`, whatever it says.
 */
const knownReceiptStatuses = [
  "stored",
  "idempotent",
  "completed",
  "conflict",
  "sealed",
  "snapshot_mismatch",
  "completion_conflict",
] as const;

/**
 * Why an attempt failed, in Runtime's own codes: the Run has no delivery target; the attempt ran
 * out of time; the receiver refused with an HTTP status; the receiver could not be reached, while
 * overloaded, for good as Cloudflare marks it, or otherwise; its answer was no receipt; its receipt
 * named a status Runtime knows, a status it does not, or none; or the attempt failed with a defect.
 */
export const deliveryFailureCode = Schema.Union([
  Schema.Literals([
    "missing_completion_callback",
    "callback_timed_out",
    "callback_overloaded",
    "callback_permanent_refusal",
    "callback_failed",
    "callback_invalid_ack",
    "callback_invalid_receipt",
    "callback_invalid_status",
    "delivery_defect",
    ...knownReceiptStatuses.map((status) => `callback_${status}` as const),
  ]),
  Schema.TemplateLiteral(["callback_http_", Schema.Int]),
]);

export type DeliveryFailureCode = typeof deliveryFailureCode.Type;

/** What one attempt came to: the Lifecycle's outcome, and the failure's code when it failed. */
export type AttemptOutcome = Readonly<{
  outcome: DeliveryOutcome;
  error: DeliveryFailureCode | null;
}>;

/** Where and what to deliver: the Start's target, and the frozen result. */
export type DeliveryPlan = Readonly<{
  runId: string;
  target: RuntimeDeliveryTarget | null;
  /** The frozen transcript; none for a Run that failed to start. */
  snapshot: RuntimeTranscriptSnapshot | null;
  result: RuntimeTerminalResult;
}>;

/**
 * What a failure to reach the receiver says, by Cloudflare's properties alone: its code, and whether
 * it is final. Its message is never read: a receiver's exception may echo what it refused.
 */
type TransportFailure = Readonly<{ code: DeliveryFailureCode; permanent: boolean }>;

const FailureFields = Schema.Struct({
  overloaded: Schema.optional(Schema.Boolean),
  retryable: Schema.optional(Schema.Boolean),
});

const readFailureFields = Schema.decodeUnknownOption(FailureFields);

/**
 * What a failure's fields say: an overloaded receiver is retried, and only an explicit
 * `retryable: false` is final.
 */
const fromFields = (failure: typeof FailureFields.Type): TransportFailure => {
  if (failure.overloaded === true) return { code: "callback_overloaded", permanent: false };

  return failure.retryable === false
    ? { code: "callback_permanent_refusal", permanent: true }
    : { code: "callback_failed", permanent: false };
};

/** A receipt's status as Runtime names it: a status it knows, or `callback_invalid_receipt`. */
function receiptCode(status: string): DeliveryFailureCode {
  const known = knownReceiptStatuses.find((each) => each === status);

  return known === undefined ? "callback_invalid_receipt" : `callback_${known}`;
}

class CallbackTimedOut extends Data.TaggedError("CallbackTimedOut") {}

/**
 * A receiver's acknowledgement: the application's `{ ok: true }` for a failed-start or lost
 * result, and nothing else, or a version 2 receipt, whose snapshot holds nothing else either.
 */
const decodeReceipt = Schema.decodeUnknownSync(
  Schema.Union([
    closedStruct({ ok: Schema.Literal(true) }),
    Schema.Struct({
      version: Schema.Literal(2),
      status: Schema.String,
      requestedMatches: Schema.Boolean,
      storedSnapshot: Schema.NullOr(
        closedStruct({
          revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
          digest: Schema.String,
          turnCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        }),
      ),
    }),
  ]),
);

/**
 * A receiver's acknowledgement: one of the
 * receipts above, or refused: an answer that holds neither throws.
 */
function decodeCallbackReceipt(answer: unknown) {
  const receipt = decodeReceipt(answer);

  return "version" in receipt
    ? { ok: true as const, ...receipt }
    : { ok: true as const, status: null };
}

type Receipt = ReturnType<typeof decodeCallbackReceipt>;

type CallbackKind = "transcript" | "result" | "not_live";

export type CallbackOutcome =
  | Readonly<{ delivered: true }>
  | Readonly<{ delivered: false; error: DeliveryFailureCode; permanent: boolean }>;

/** The frozen result's attempt: its transcript, then the result, by `deadlineAt`. */
export function deliverResult(
  transport: RuntimeDelivery,
  plan: DeliveryPlan,
  deadlineAt: number,
): Effect.Effect<AttemptOutcome> {
  return Effect.gen(function* () {
    if (plan.target === null)
      return { outcome: "permanent_refusal", error: "missing_completion_callback" } as const;

    if (plan.snapshot !== null) {
      const transcript = yield* deliverSnapshot(
        transport,
        plan.runId,
        plan.target,
        plan.snapshot,
        deadlineAt,
      );

      if (!transcript.delivered) return attemptOutcome(transcript);
    }

    const outcome = yield* callback(
      transport,
      plan.target,
      "completeRun",
      plan.result,
      plan.result.outcome === "failed_to_start" || plan.result.outcome === "lost"
        ? "not_live"
        : "result",
      "transcriptSnapshot" in plan.result ? plan.result.transcriptSnapshot : null,
      deadlineAt,
    );

    return attemptOutcome(outcome);
  });
}

/** One transcript revision, as the version 2 snapshot callback. */
export function deliverSnapshot(
  transport: RuntimeDelivery,
  runId: string,
  target: RuntimeDeliveryTarget | null,
  snapshot: RuntimeTranscriptSnapshot,
  deadlineAt: number,
): Effect.Effect<CallbackOutcome> {
  const delivered: RuntimeTranscriptUpdatedCallback = {
    version: 2,
    type: runtimeTranscriptUpdatedCallbackType,
    runId,
    snapshot,
  };

  return callback(
    transport,
    target,
    "recordTranscript",
    delivered,
    "transcript",
    snapshot,
    deadlineAt,
  );
}

function attemptOutcome(outcome: CallbackOutcome): AttemptOutcome {
  if (outcome.delivered) return { outcome: "delivered", error: null };

  return {
    outcome: outcome.permanent ? "permanent_refusal" : "temporary_failure",
    error: outcome.error,
  };
}

function callback<Callback extends "recordTranscript" | "completeRun">(
  transport: RuntimeDelivery,
  target: RuntimeDeliveryTarget | null,
  method: Callback,
  delivered: ApplicationDelivery<Callback>,
  kind: CallbackKind,
  requested: RuntimeTranscriptSnapshotRef | null,
  deadlineAt: number,
): Effect.Effect<CallbackOutcome> {
  return transport.deliver(target, method, delivered).pipe(
    Effect.map((answer: ApplicationAnswer<Callback>) =>
      classify(kind, requested, receiptOf(answer)),
    ),
    untilDeadline(deadlineAt, () => Effect.fail(new CallbackTimedOut())),
    Effect.catchTags({
      CallbackTimedOut: () =>
        Effect.succeed<CallbackOutcome>({
          delivered: false,
          error: "callback_timed_out",
          permanent: false,
        }),
      // The receiver's refusal, by its status: a retryable one (408, 429, 5xx) is temporary.
      ApplicationRefused: ({ status }) =>
        Effect.succeed<CallbackOutcome>({
          delivered: false,
          error: `callback_http_${status}`,
          permanent: !isTemporaryRefusal(status),
        }),
      ApplicationUnanswered: ({ cause }) => {
        const failure = transportFailure(cause);

        return Effect.succeed<CallbackOutcome>({
          delivered: false,
          error: failure.code,
          permanent: failure.permanent,
        });
      },
    }),
  );
}

/**
 * A failure to reach the receiver, as the platform throws it: an `Error` whose own properties
 * may carry Cloudflare's `overloaded` and `retryable`. Anything else, a thrown value that is not an
 * object or whose fields are not of these types, is a failure with nothing more to say, which
 * counts as temporary.
 */
function transportFailure(cause: unknown): TransportFailure {
  return Option.match(readFailureFields(cause), {
    onNone: () => ({ code: "callback_failed", permanent: false }),
    onSome: fromFields,
  });
}

function receiptOf(
  answer: ApplicationAnswer<"recordTranscript" | "completeRun">,
): Receipt | Readonly<{ ok: false }> {
  try {
    return decodeCallbackReceipt(answer);
  } catch {
    return { ok: false };
  }
}

/** The receipt statuses that say the receiver stored what was sent, per callback. */
const storedStatuses = {
  transcript: ["stored", "idempotent"],
  result: ["completed", "idempotent"],
  not_live: [],
} as const satisfies Readonly<Record<CallbackKind, readonly string[]>>;

function classify(
  kind: CallbackKind,
  requested: RuntimeTranscriptSnapshotRef | null,
  receipt: Receipt | Readonly<{ ok: false }>,
): CallbackOutcome {
  if (!receipt.ok) return { delivered: false, error: "callback_invalid_ack", permanent: true };

  if (kind === "not_live")
    return receipt.status === null
      ? { delivered: true }
      : { delivered: false, error: receiptCode(receipt.status), permanent: true };

  if (
    receipt.status !== null &&
    storedStatuses[kind].some((stored) => stored === receipt.status) &&
    receipt.requestedMatches &&
    sameSnapshot(receipt.storedSnapshot, requested)
  )
    return { delivered: true };

  // A contradictory or unknown receipt would be given again: it is permanent.
  return {
    delivered: false,
    error: receipt.status === null ? "callback_invalid_status" : receiptCode(receipt.status),
    permanent: true,
  };
}

function sameSnapshot(
  stored: RuntimeTranscriptSnapshotRef | null | undefined,
  requested: RuntimeTranscriptSnapshotRef | null,
): boolean {
  return (
    stored !== null &&
    stored !== undefined &&
    requested !== null &&
    stored.revision === requested.revision &&
    stored.digest === requested.digest &&
    stored.turnCount === requested.turnCount
  );
}
