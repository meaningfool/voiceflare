import { Schema } from "effect";
import { serialized } from "../structs.ts";

const identity = Schema.Trim.check(Schema.isNonEmpty());
export const connectionPayloadSchema = Schema.MutableJson;

export type ConnectionPayload = typeof connectionPayloadSchema.Type;

export const runtimeConnectionExchangeSchema = Schema.Struct({
  exchangeId: identity,
  input: Schema.optionalKey(connectionPayloadSchema),
});

const validationRequestSchema = Schema.Struct({
  profile: identity,
  connection: runtimeConnectionExchangeSchema,
});

const validationResponseSchema = Schema.Struct({ profile: identity, fingerprint: identity });

const resultSchema = Schema.Struct({
  runId: identity,
  exchangeId: identity,
  acceptance: Schema.Literals(["accepted", "not_accepted", "unresolved"]),
  reply: Schema.optionalKey(connectionPayloadSchema),
  diagnostics: Schema.optionalKey(connectionPayloadSchema),
  error: Schema.optionalKey(Schema.NonEmptyString),
});

// Each envelope is read from its JSON copy, so an inherited field is never part of it.
const strict = { onExcessProperty: "error" } as const;

export const decodeRuntimeConnectionExchange = Schema.decodeUnknownSync(
  serialized(runtimeConnectionExchangeSchema),
  strict,
);

export const decodeRuntimeConnectionValidationRequest = Schema.decodeUnknownSync(
  serialized(validationRequestSchema),
  strict,
);

export const decodeRuntimeConnectionValidationResponse = Schema.decodeUnknownSync(
  serialized(validationResponseSchema),
  strict,
);

export const decodeRuntimeConnectionResult = Schema.decodeUnknownSync(
  serialized(resultSchema),
  strict,
);

export type RuntimeConnectionExchange = typeof runtimeConnectionExchangeSchema.Type;

/** The Realtime browser connection profile: an SDP offer and its answer. */
export const realtimeConnectionProfile = "realtime-v1";

/**
 * A connection profile's setup. A registry entry declares one for each profile it accepts;
 * the setup alone decodes and fingerprints that profile's native connection input.
 */
export type ConnectionSetup = Readonly<{
  profile: string;
  /** Decodes the native input and returns its fingerprint. */
  validate(input: ConnectionPayload | undefined): Promise<Readonly<{ fingerprint: string }>>;
}>;

export type RuntimeConnectionValidationRequest = typeof validationRequestSchema.Type;

export type RuntimeConnectionValidationResponse = typeof validationResponseSchema.Type;

export type RuntimeConnectionResult = typeof resultSchema.Type;
