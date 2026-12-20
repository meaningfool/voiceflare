import { Schema } from "effect";
import { serialized } from "../structs.ts";

const identity = Schema.Trim.check(Schema.isNonEmpty());
export const connectionPayloadSchema = Schema.MutableJson;

export type ConnectionPayload = typeof connectionPayloadSchema.Type;

export const runtimeConnectionExchangeSchema = Schema.Struct({
  exchangeId: identity,
  input: Schema.optionalKey(connectionPayloadSchema),
});

/** A connection exchange in a profile, as the application checks it before any Run. */
const validationRequestSchema = Schema.Struct({
  profile: identity,
  connection: runtimeConnectionExchangeSchema,
});

/** The profile's fingerprint of a checked connection's input. */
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

/** The formats of a `ws-media-v1` Run's audio, as its Start's reply names them. */
export const wsMediaFormatsSchema = Schema.Struct({ input: pcm16Format, output: pcm16Format });

/**
 * A Run's attachment token: 32 random bytes, base64url without padding. Runtime makes it at the
 * Start, holds it in memory alone, and accepts the Run's media attachment only with it.
 */
const attachmentTokenSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));

/**
 * A `ws-media-v1` Start's reply: the formats of the audio the browser sends (`input`) and of the
 * audio it plays (`output`), and the Run's attachment token, which the browser offers when it
 * attaches (`attachmentProtocols`). A repeated exchange answered after a restart, which ended the
 * Run, has no token: Runtime keeps none across one.
 */
export const wsMediaReplySchema = Schema.Struct({
  formats: wsMediaFormatsSchema,
  attachmentToken: Schema.optionalKey(attachmentTokenSchema),
});

/**
 * The WebSocket subprotocol of a `ws-media-v1` attachment. The browser offers it with the Run's
 * token, and Runtime's upgrade selects it, never the token.
 */
export const wsMediaSubprotocol = "ws-media-v1";

/** The subprotocol that carries a Run's attachment token: a browser sets no header on a WebSocket. */
const attachmentTokenPrefix = "ws-media-token.";

/** The subprotocols a browser offers when it attaches to a Run, its attachment token among them. */
export const attachmentProtocols = (token: string): readonly string[] => [
  wsMediaSubprotocol,
  `${attachmentTokenPrefix}${token}`,
];

/**
 * The attachment token an upgrade offers in its `Sec-WebSocket-Protocol` header, or null when it
 * offers none, or more than one.
 */
export const offeredAttachmentToken = (header: string | null): string | null => {
  const offered = (header ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol.startsWith(attachmentTokenPrefix));

  return offered.length === 1 ? (offered[0]?.slice(attachmentTokenPrefix.length) ?? null) : null;
};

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
