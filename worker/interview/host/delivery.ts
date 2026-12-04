/**
 * One delivery attempt of the frozen result (D27), over the host's delivery transport
 * (`createRuntimeHostDelivery`, the applications' RPC methods), in package 7's callback formats
 * and with its receipt rules (`worker/runtime/runtimePublicationOutbox.ts`, which this replaces):
 *
 * - The transcript goes first, as package 7's version 2 snapshot callback, then the result: the
 *   terminal result for a Run that went live, or the failed-start result, which carries no
 *   transcript. Both go to the Start's delivery target, to its `recordTranscript` and
 *   `completeRun` methods (`ApplicationCallbacks`, #1104): a Run with a target receives every
 *   delivery, and one without receives none. The attempt is bounded as a whole by one deadline,
 *   which bounds Runtime's wait: no deadline crosses an RPC call. The same frozen result always
 *   makes the same deliveries, so a receiver that already stored it answers that nothing changed.
 * - A receipt delivers when the receiver says it stored exactly that snapshot or result. A
 *   refusal it would give again (a refusal's status, a contradictory or invalid receipt) is
 *   permanent, as package 7 blocks it; a retryable status (408, 429, 5xx), the deadline and a
 *   transport failure are temporary.
 * - A transport failure is classified from the properties Cloudflare sets where it sets them:
 *   `overloaded` is temporary, so the receiver gets D27's retries within the limit (decided on
 *   2026-11-06), and `retryable: false` is permanent. On workerd a receiver's exception crosses a
 *   service binding with `remote` and with its own properties, and nothing sets `retryable`, so
 *   such a failure keeps package 7's mapping: temporary.
 * - A live transcript revision goes out the same way, best effort: its outcome changes nothing.
 *
 * Piece: host
 * Implements: D27
 * I/O: the host's delivery transport.
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */
import { Data, Effect, Option, Schema } from "effect";
import type { ApplicationAnswer, ApplicationDelivery } from "../../runtime/applicationCallbacks.ts";
import type { RuntimeDelivery } from "../../runtime/runtimeDelivery.ts";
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

/** What one attempt came to: the Lifecycle's outcome, and package 7's error text when it failed. */
export type AttemptOutcome = Readonly<{ outcome: DeliveryOutcome; error: string | null }>;

/** Where and what to deliver: the Start's target, and the frozen result. */
export type DeliveryPlan = Readonly<{
  runId: string;
  target: RuntimeDeliveryTarget | null;
  /** The frozen transcript; none for a Run that failed to start. */
  snapshot: RuntimeTranscriptSnapshot | null;
  result: RuntimeTerminalResult;
}>;

/** What a failure to reach the receiver says: its message, and Cloudflare's properties. */
type TransportFailure = Readonly<{ message: string; permanent: boolean }>;

const FailureFields = Schema.Struct({
  message: Schema.optional(Schema.String),
  overloaded: Schema.optional(Schema.Boolean),
  retryable: Schema.optional(Schema.Boolean),
});

const decodeFailureFields = Schema.decodeUnknownSync(FailureFields);

const readFailureFields = Schema.decodeUnknownOption(FailureFields);

/** What a failure's fields say: its message, and whether the receiver may be tried again. */
const fromFields = (failure: typeof FailureFields.Type): TransportFailure => ({
  message:
    failure.message !== undefined && failure.message.length > 0
      ? failure.message
      : "callback_failed",
  // An overloaded receiver gets D27's retries; only an explicit `retryable: false` is final.
  permanent: failure.overloaded !== true && failure.retryable === false,
});

/**
 * A failure to reach the receiver, as the platform throws it: an `Error` whose own properties
 * may carry Cloudflare's `overloaded` and `retryable`. Anything else is a failure with nothing
 * more to say, which keeps package 7's mapping (temporary). A thrown value that is not an object,
 * or whose fields are not of these types, throws.
 */
export function decodeTransportFailure(cause: unknown): TransportFailure {
  return fromFields(decodeFailureFields(cause));
}

class CallbackTimedOut extends Data.TaggedError("CallbackTimedOut") {}

/**
 * A receiver's acknowledgement: Lab's failed-start `{ ok: true }`, and nothing else, or a
 * version 2 receipt, whose snapshot holds nothing else either.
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
 * A receiver's acknowledgement, as package 7 reads it (`readCallbackAcknowledgement`): one of the
 * receipts above, or refused: an answer that holds neither throws.
 */
export function decodeCallbackReceipt(answer: unknown) {
  const receipt = decodeReceipt(answer);

  return "version" in receipt
    ? { ok: true as const, ...receipt }
    : { ok: true as const, status: null };
}

type Receipt = ReturnType<typeof decodeCallbackReceipt>;

type CallbackKind = "transcript" | "result" | "failed_start";

export type CallbackOutcome =
  | Readonly<{ delivered: true }>
  | Readonly<{ delivered: false; error: string; permanent: boolean }>;

/** The frozen result's attempt: its transcript, then the result, by `deadlineAt` (D27). */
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
      plan.result.outcome === "failed_to_start" ? "failed_start" : "result",
      "transcriptSnapshot" in plan.result ? plan.result.transcriptSnapshot : null,
      deadlineAt,
    );

    return attemptOutcome(outcome);
  });
}

/** One transcript revision, as package 7's version 2 snapshot callback. */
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
        Effect.succeed({ delivered: false, error: "callback_timed_out", permanent: false }),
      // The receiver's refusal, by its status: a retryable one (408, 429, 5xx) is temporary.
      ApplicationRefused: ({ status }) =>
        Effect.succeed({
          delivered: false,
          error: `callback_http_${String(status)}`,
          permanent: !(status === 408 || status === 429 || status >= 500),
        }),
      ApplicationUnanswered: ({ cause }) => {
        const failure = transportFailure(cause);

        return Effect.succeed({
          delivered: false,
          error: failure.message,
          permanent: failure.permanent,
        });
      },
    }),
  );
}

/** A failure to reach the receiver, or package 7's mapping when it says nothing more. */
function transportFailure(cause: unknown): TransportFailure {
  return Option.match(readFailureFields(cause), {
    onNone: () => ({ message: "callback_failed", permanent: false }),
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
  failed_start: [],
} as const satisfies Readonly<Record<CallbackKind, readonly string[]>>;

function classify(
  kind: CallbackKind,
  requested: RuntimeTranscriptSnapshotRef | null,
  receipt: Receipt | Readonly<{ ok: false }>,
): CallbackOutcome {
  if (!receipt.ok) return { delivered: false, error: "callback_invalid_ack", permanent: true };

  if (kind === "failed_start")
    return receipt.status === null
      ? { delivered: true }
      : { delivered: false, error: `callback_${receipt.status}`, permanent: true };

  if (
    receipt.status !== null &&
    storedStatuses[kind].some((stored) => stored === receipt.status) &&
    receipt.requestedMatches &&
    sameSnapshot(receipt.storedSnapshot, requested)
  )
    return { delivered: true };

  // A contradictory or unknown receipt would be given again: package 7 blocks it.
  return {
    delivered: false,
    error: `callback_${receipt.status ?? "invalid_status"}`,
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
