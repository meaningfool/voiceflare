import { Schema } from "effect";
import { conversationPositionSchema } from "../shared/contracts/conversationRecords.ts";

/** Runtime's record of one provider function call and what Runtime did with it. */
export const runtimeToolCallRecordType = "runtime.tool_call_handled";

const identifier = Schema.NonEmptyString;

/**
 * Where the interview stood, in the live events' vocabulary (#1257): live, the design's step
 * label; in the closing, whether it speaks a farewell. A record stored before #1257 names package
 * 7's state instead, which this reader keeps as stored: `question` does not say which question.
 * Lab keeps a Run's records for 30 days, so that variant can go 30 days after the
 * release that ships #1257.
 */
const stateSchema = Schema.Union([
  conversationPositionSchema,
  Schema.Literals(["interviewing", "question", "goodbye", "finishing"]),
]);

/**
 * Where the interview stood when Runtime received the call. For Questions, `context` carries the
 * Question index. Arguments are never stored, only their UTF-8 byte length. Records before #1272
 * also carried package 7's `visitId` and `operationId`, always null; the owned value excludes them.
 */
const callFields = {
  toolName: Schema.String,
  toolCallId: Schema.NullOr(identifier),
  responseId: Schema.NullOr(identifier),
  argumentsBytes: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  state: Schema.NullOr(stateSchema),
  context: Schema.optionalKey(Schema.Json),
};

export const runtimeToolCallPayloadSchema = Schema.Union([
  // `to` is null only for a Run without a Conversation visit, whose finish ends the Run.
  Schema.Struct({
    ...callFields,
    outcome: Schema.Literal("transitioned"),
    to: Schema.NullOr(stateSchema),
  }),
  Schema.Struct({
    ...callFields,
    outcome: Schema.Literal("ignored"),
    reason: Schema.Literals([
      // The Conversation evaluated the call and kept its state, such as
      // `next_question` on the last Question.
      "no_transition",
      // The current state does not accept this tool, or its report authority is no longer current.
      "not_accepted",
      // The call's response belongs to an earlier visit.
      "out_of_scope",
      // Runtime was not in Live, or did not interpret this receipt.
      "not_interpreted",
    ]),
  }),
  Schema.Struct({
    ...callFields,
    outcome: Schema.Literal("rejected"),
    reason: Schema.Literals(["unknown_tool", "undecodable"]),
  }),
]);

export type RuntimeToolCallPayload = typeof runtimeToolCallPayloadSchema.Type;

/** The payload as Runtime describes it, carrying the visit's own Conversation context value. */
export type RuntimeToolCallDescription = RuntimeToolCallPayload extends infer Payload
  ? Payload extends unknown
    ? Omit<Payload, "context"> & Readonly<{ context?: unknown }>
    : never
  : never;

/** What Runtime did with one call, decided where it interprets the call. */
export type RuntimeToolCallOutcome =
  | Readonly<{
      outcome: "transitioned";
      to: Extract<RuntimeToolCallPayload, { outcome: "transitioned" }>["to"];
    }>
  | Readonly<{
      outcome: "ignored";
      reason: Extract<RuntimeToolCallPayload, { outcome: "ignored" }>["reason"];
    }>
  | Readonly<{
      outcome: "rejected";
      reason: Extract<RuntimeToolCallPayload, { outcome: "rejected" }>["reason"];
    }>;

const decodePayloadJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(runtimeToolCallPayloadSchema),
);

/**
 * Decodes a stored record's `payloadJson`, and throws when it is not a tool call's payload. The
 * Run diagnostic context fields that Runtime adds to every Runtime record are excluded from the
 * owned value.
 */
export function decodeRuntimeToolCallPayload(payloadJson: string): RuntimeToolCallPayload {
  return decodePayloadJson(payloadJson);
}
