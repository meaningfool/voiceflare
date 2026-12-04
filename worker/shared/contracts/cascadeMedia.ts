import { Schema } from "effect";
import { closedStruct, serialized } from "../structs.ts";

/**
 * The Cascade browser media profile: Runtime's own media protocol between a Cascade
 * browser client and the Run's Cascade media session, carried by one WebSocket attachment.
 */
export const cascadeMediaConnectionProfile = "cascade-media-v1";

/** The interviewer audio every output of this profile carries: 16-bit PCM, 24 kHz, mono. */
export const cascadeMediaOutputFormat = Object.freeze({
  encoding: "pcm_s16le",
  sampleRate: 24_000,
  channels: 1,
} as const);

/** The participant audio the browser streams while listening: 16-bit PCM, 16 kHz, mono. */
export const cascadeMediaInputFormat = Object.freeze({
  encoding: "pcm_s16le",
  sampleRate: 16_000,
  channels: 1,
} as const);

const identity = Schema.NonEmptyString;
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const audio = Schema.String.check(Schema.isBase64());

// The formats and the reply refuse a field they do not name, whatever the decode around them
// does with fields its own contract leaves out.
const outputFormatSchema = closedStruct({
  encoding: Schema.Literal(cascadeMediaOutputFormat.encoding),
  sampleRate: Schema.Literal(cascadeMediaOutputFormat.sampleRate),
  channels: Schema.Literal(cascadeMediaOutputFormat.channels),
});

const inputFormatSchema = closedStruct({
  encoding: Schema.Literal(cascadeMediaInputFormat.encoding),
  sampleRate: Schema.Literal(cascadeMediaInputFormat.sampleRate),
  channels: Schema.Literal(cascadeMediaInputFormat.channels),
});

/** The browser's Start connection input: the profile needs no native negotiation. */
export const cascadeMediaConnectionInputSchema = Schema.Record(Schema.String, Schema.Never);

/** Runtime's Start reply: the output format the browser plays and the input format it sends. */
export const cascadeMediaConnectionReplySchema = closedStruct({
  output: outputFormatSchema,
  input: inputFormatSchema,
});

export type CascadeMediaConnectionReply = typeof cascadeMediaConnectionReplySchema.Type;

/**
 * Messages from the media session to the browser. Each interviewer output is identified,
 * its audio chunks are numbered in order, and it ends with exactly one of `output.ended`,
 * `output.cancelled` or `output.failed`. An output that ended can still be cancelled once, when
 * the conversation moved on while the browser may still be playing it: the browser stops it as
 * it stops any cancelled output. `input.listening` identifies one listening
 * opportunity: the browser streams its microphone for it once the output it names, if any,
 * has finished playing locally, and stops at `input.closed` for that opportunity.
 */
export const cascadeMediaServerMessageSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("output.started"), outputId: identity }),
  Schema.Struct({
    type: Schema.Literal("output.audio"),
    outputId: identity,
    sequence: count,
    audio,
  }),
  Schema.Struct({ type: Schema.Literal("output.ended"), outputId: identity, chunkCount: count }),
  Schema.Struct({ type: Schema.Literal("output.cancelled"), outputId: identity }),
  Schema.Struct({ type: Schema.Literal("output.failed"), outputId: identity, code: identity }),
  Schema.Struct({
    type: Schema.Literal("input.listening"),
    opportunityId: identity,
    afterOutputId: Schema.NullOr(identity),
  }),
  Schema.Struct({ type: Schema.Literal("input.closed"), opportunityId: identity }),
]);

export type CascadeMediaServerMessage = typeof cascadeMediaServerMessageSchema.Type;

/** The Cascade browser's decoder of one parsed media-session message. */
export const decodeCascadeMediaServerMessage = Schema.decodeUnknownSync(
  serialized(cascadeMediaServerMessageSchema),
  { onExcessProperty: "error" },
);

/**
 * An accepted Start: Runtime's reply for this profile. The envelope leaves out fields it does not
 * name, such as Runtime's diagnostics.
 */
export const cascadeMediaStartReplySchema = serialized(
  Schema.Struct({
    runId: identity,
    exchangeId: identity,
    acceptance: Schema.Literal("accepted"),
    reply: cascadeMediaConnectionReplySchema,
  }),
);

/** The Cascade browser's decoder of an accepted Start. */
export const decodeCascadeMediaStartReply = Schema.decodeUnknownSync(cascadeMediaStartReplySchema);

/**
 * The browser's message to the media session: microphone audio in the input format,
 * ordinary silence included, for the listening opportunity it names.
 */
export const cascadeMediaClientMessageSchema = Schema.Struct({
  type: Schema.Literal("input.audio"),
  opportunityId: identity,
  audio,
});

export type CascadeMediaClientMessage = typeof cascadeMediaClientMessageSchema.Type;

/** The media session's decoder of one WebSocket text message from the attached browser. */
export const decodeCascadeMediaClientMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(cascadeMediaClientMessageSchema),
  { onExcessProperty: "error" },
);
