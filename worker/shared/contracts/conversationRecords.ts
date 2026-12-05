import { Schema } from "effect";
import { closedStruct } from "../structs.ts";

/**
 * The records each conversation keeps of itself in its Run's diagnostics, which the Runtime's host
 * keeps (`worker/runtime-core/host/hostedRun.ts`). Where they name where the conversation stands,
 * they use the live events' vocabulary (#1257, as `runtime.conversation_state` since #1230): live,
 * the design's step label; in the closing, whether it speaks a farewell.
 */
type ConversationIdentity = Readonly<{ id: string; version: number }>;

const livePosition = closedStruct({ phase: Schema.Literal("live"), step: Schema.NonEmptyString });

const closingPosition = closedStruct({
  phase: Schema.Literal("closing"),
  farewell: Schema.Boolean,
});

/**
 * Where the conversation stands, as `runtime.conversation_state` names it without its deadline:
 * live, the design's step label (`conversation`); in the closing, whether it speaks a farewell.
 */
export const conversationPositionSchema = Schema.Union([livePosition, closingPosition]);

export type ConversationPosition = typeof conversationPositionSchema.Type;

/** Either end of a `conversation.transition`: a position, or the Run's ending, which ends it. */
export const conversationTransitionEndSchema = Schema.Union([
  livePosition,
  closingPosition,
  closedStruct({ phase: Schema.Literal("ending") }),
]);

export type ConversationTransitionEnd = typeof conversationTransitionEndSchema.Type;

const transitionSchema = closedStruct({
  from: conversationTransitionEndSchema,
  to: conversationTransitionEndSchema,
});

export const providerLedIdentity = Object.freeze({ id: "provider-led", version: 1 });

const closingLimitationSchema = Schema.Literals([
  "agent_output_not_fully_delivered",
  "closing_response_failed",
  "closing_cutoff_exhausted",
  "closing_recovery_uncertain",
  "closing_interrupted",
]);

const closingAssessmentSchema = closedStruct({
  warnings: Schema.Array(closingLimitationSchema),
  finalizedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  endReason: Schema.String,
});

/** The diagnostic an interview records when it assesses its closing. */
export const closingAssessmentType = "conversation.closing_assessment";

/** The records the provider-led conversation keeps: its transitions and its closing assessment. */
export const providerLedDiagnostics = Object.freeze({
  [closingAssessmentType]: closingAssessmentSchema,
  "conversation.transition": transitionSchema,
});

/** Every conversation, by identity, with the records it declares: provider-led alone. */
export const conversationModules: readonly Readonly<{
  identity: ConversationIdentity;
  diagnostics: Readonly<Record<string, Schema.Top>>;
}>[] = Object.freeze([{ identity: providerLedIdentity, diagnostics: providerLedDiagnostics }]);

/**
 * The declaration of a conversation's closing assessment, when it assesses its closing; none for
 * a conversation that has no closing or is not listed here.
 */
export function closingAssessmentOf(conversation: ConversationIdentity): Schema.Top | undefined {
  const module = conversationModules.find(
    ({ identity }) => identity.id === conversation.id && identity.version === conversation.version,
  );

  return module === undefined
    ? undefined
    : new Map(Object.entries(module.diagnostics)).get(closingAssessmentType);
}
