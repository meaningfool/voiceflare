import { Schema } from "effect";
import { serialized } from "../structs.ts";

const runId = Schema.Trim.check(Schema.isNonEmpty());

const strict = { onExcessProperty: "error" } as const;

export const decodeRuntimeAcceptanceRequest = Schema.decodeUnknownSync(
  serialized(Schema.Struct({ runId })),
  strict,
);

export const decodeRuntimeAcceptanceResponse = Schema.decodeUnknownSync(
  serialized(Schema.Struct({ runId, acceptance: Schema.Literals(["accepted", "not_accepted"]) })),
  strict,
);

export type RuntimeAcceptance = ReturnType<typeof decodeRuntimeAcceptanceResponse>["acceptance"];
