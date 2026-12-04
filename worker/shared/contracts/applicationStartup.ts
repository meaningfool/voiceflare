import { Schema } from "effect";

import { serialized } from "../structs.ts";

const runId = Schema.Trim.check(Schema.isNonEmpty());
const timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const strict = { onExcessProperty: "error" } as const;

export const applicationStartupStatuses = ["pending", "succeeded", "failed"] as const;

export type ApplicationStartupStatus = (typeof applicationStartupStatuses)[number];

export const decodeRuntimeReadinessCallback = Schema.decodeUnknownSync(
  serialized(Schema.Struct({ runId, liveAt: timestamp })),
  strict,
);

export const decodeApplicationStartupDisposition = Schema.decodeUnknownSync(
  serialized(
    Schema.Struct({
      runId,
      disposition: Schema.Literals(applicationStartupStatuses),
      decidedAt: Schema.NullOr(timestamp),
      reason: Schema.NullOr(Schema.Trim.check(Schema.isNonEmpty())),
      stopRequired: Schema.Boolean,
    }),
  ),
  strict,
);

export const decodeRuntimeRequiredStopRequest = Schema.decodeUnknownSync(
  serialized(Schema.Struct({ runId, reason: Schema.Literal("application_startup_failed") })),
  strict,
);

/**
 * Runtime accepts every required stop. `acceptance` says whether Runtime ever accepted the Run:
 * `not_accepted` means Runtime fenced a Run it never accepted, so no Runtime result will follow.
 */
export const decodeRuntimeRequiredStopAcknowledgement = Schema.decodeUnknownSync(
  serialized(
    Schema.Struct({
      runId,
      accepted: Schema.Literal(true),
      acceptance: Schema.Literals(["accepted", "not_accepted"]),
    }),
  ),
  strict,
);

export type ApplicationStartupDisposition = ReturnType<typeof decodeApplicationStartupDisposition>;
