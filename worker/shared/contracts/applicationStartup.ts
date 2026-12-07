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

export type ApplicationStartupDisposition = ReturnType<typeof decodeApplicationStartupDisposition>;
