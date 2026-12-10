import { Schema } from "effect";
import { serialized } from "../structs.ts";

const identity = Schema.Trim.check(Schema.isNonEmpty());
export const connectionPayloadSchema = Schema.MutableJson;

export type ConnectionPayload = typeof connectionPayloadSchema.Type;

export const runtimeConnectionExchangeSchema = Schema.Struct({
  exchangeId: identity,
  input: Schema.optionalKey(connectionPayloadSchema),
});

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

export type RuntimeConnectionExchange = typeof runtimeConnectionExchangeSchema.Type;

/** The Realtime browser connection profile: an SDP offer and its answer. */
export const realtimeConnectionProfile = "realtime-v1";

/**
 * The WebSocket media profile (`docs/plans/ws-media-v1.md`): the browser's audio goes to and
 * from the Run over one WebSocket, as raw PCM, in the formats the Start's reply gives it.
 */
export const wsMediaConnectionProfile = "ws-media-v1";

const positive = Schema.Int.check(Schema.isGreaterThan(0));

/** One direction's audio on a `ws-media-v1` attachment: raw 16-bit little-endian PCM. */
const pcm16Format = Schema.Struct({
  encoding: Schema.Literal("pcm16le"),
  sampleRateHz: positive,
  channels: positive,
});

/**
 * A `ws-media-v1` Start's reply: the formats of the audio the browser sends (`input`) and of the
 * audio it plays (`output`).
 */
export const wsMediaReplySchema = Schema.Struct({
  formats: Schema.Struct({ input: pcm16Format, output: pcm16Format }),
});

/**
 * A connection profile's setup. A registry entry declares one for each profile it accepts;
 * the setup alone decodes and fingerprints that profile's native connection input.
 */
export type ConnectionSetup = Readonly<{
  profile: string;
  /** Decodes the native input and returns its fingerprint. */
  validate(input: ConnectionPayload | undefined): Promise<Readonly<{ fingerprint: string }>>;
}>;

export type RuntimeConnectionResult = typeof resultSchema.Type;
