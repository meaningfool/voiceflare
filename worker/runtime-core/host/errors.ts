/**
 * The host's declared request failures, each carrying its public code, and the status it is
 * answered with. The edge maps each by its tag; anything undeclared is a defect.
 *
 * Piece: host
 * Implements: none
 */
import { Data, Match, Option, Schema } from "effect";

/** The request is malformed (400). */
export class RequestInvalid extends Data.TaggedError("RequestInvalid")<{ readonly code: string }> {}

/** No Run has started on this host (404). */
export class RunNotStarted extends Data.TaggedError("RunNotStarted")<{
  readonly code: "runtime_controller_not_started";
}> {}

/** The request conflicts with this host's Run, its start or its exchange (409). */
export class RequestConflict extends Data.TaggedError("RequestConflict")<{
  readonly code: string;
}> {}

/**
 * Why an application was unavailable for a Start's authorization, in Runtime's own codes: it did
 * not answer within the admission's bound, it refused for now with this status, or it gave no
 * answer at all, whatever the platform said of it.
 */
export const unavailableReason = Schema.Union([
  Schema.Literals(["runtime_delivery_admission_timeout", "application_unanswered"]),
  Schema.TemplateLiteral(["application_refused_", Schema.Int]),
]);

export type UnavailableReason = typeof unavailableReason.Type;

/**
 * Why an application was unavailable, from what its authorization's failure says: one of Runtime's
 * codes, or `application_unanswered` for any other text, which may be the platform's or the
 * application's own words and never reaches a record (#230).
 */
export const unavailableReasonOf = (said: string): UnavailableReason =>
  Option.getOrElse(
    Schema.decodeUnknownOption(unavailableReason)(said),
    (): UnavailableReason => "application_unanswered",
  );

/**
 * The delivery target was refused, with the status for its code, or the application was
 * unavailable for its authorization (`runtime_delivery_unavailable`, 503, #1243): it did not
 * answer, or refused for now, with the reason.
 */
export class DeliveryRefused extends Data.TaggedError("DeliveryRefused")<{
  readonly code:
    | "runtime_delivery_unconfigured"
    | "runtime_delivery_run_mismatch"
    | "runtime_delivery_unauthorized"
    | "runtime_delivery_admission_expired"
    | "runtime_delivery_unavailable";
  /** Why the application was unavailable, for the record; any other refusal has none. */
  readonly reason?: UnavailableReason;
}> {}

/**
 * This Runtime cannot serve the request (503): as it is configured, such as a missing key, or while
 * the object's expired storage waits to be deleted (`runtime_controller_purging`).
 */
export class Unavailable extends Data.TaggedError("Unavailable")<{ readonly code: string }> {}

/** The provider did not create the call (502). */
export class ProviderFailed extends Data.TaggedError("ProviderFailed")<{
  readonly code: "provider_call_failed" | "provider_call_missing_call_id";
}> {}

export type RequestFailure =
  | RequestInvalid
  | RunNotStarted
  | RequestConflict
  | DeliveryRefused
  | Unavailable
  | ProviderFailed;

const deliveryRefusalStatus = {
  runtime_delivery_unconfigured: 503,
  runtime_delivery_run_mismatch: 409,
  runtime_delivery_unauthorized: 403,
  runtime_delivery_admission_expired: 409,
  runtime_delivery_unavailable: 503,
} as const satisfies Record<DeliveryRefused["code"], number>;

export function failureStatus(failure: RequestFailure): number {
  return Match.valueTags(failure, {
    RequestInvalid: () => 400,
    RunNotStarted: () => 404,
    RequestConflict: () => 409,
    DeliveryRefused: (refused) => deliveryRefusalStatus[refused.code],
    Unavailable: () => 503,
    ProviderFailed: () => 502,
  });
}

/** Why a failure was answered, beyond its code: the reason an application was unavailable. */
export function failureReason(failure: RequestFailure): UnavailableReason | null {
  return failure instanceof DeliveryRefused ? (failure.reason ?? null) : null;
}

export function isDeliveryRefusal(code: string): code is DeliveryRefused["code"] {
  return code in deliveryRefusalStatus;
}
