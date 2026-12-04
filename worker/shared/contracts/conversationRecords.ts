import { Schema } from "effect";
import { closedStruct } from "../structs.ts";

/**
 * The records each interview keeps of itself in its Run's diagnostics, under package 7's record
 * names, which the Runtime's host keeps (`worker/interview/host/hostedRun.ts`) and Lab's closing
 * review and the voice suite read. Where they name where the interview stands, they use the live
 * events' vocabulary (#1257, as `runtime.conversation_state` since #1230): live, the design's step
 * label; in the closing, whether it speaks a farewell. Records stored before #1257 name package
 * 7's states (`interviewing`, `question`, `goodbye`, `complete`) instead; their readers accept both.
 */
type ConversationIdentity = Readonly<{ id: string; version: number }>;

const livePosition = closedStruct({ phase: Schema.Literal("live"), step: Schema.NonEmptyString });

const closingPosition = closedStruct({
  phase: Schema.Literal("closing"),
  farewell: Schema.Boolean,
});

/**
 * Where the interview stands, as `runtime.conversation_state` names it without its deadline: live,
 * the design's step label (`interviewing`, `question-1`, …); in the closing, whether it speaks a
 * farewell.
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

const transitionFields = {
  from: conversationTransitionEndSchema,
  to: conversationTransitionEndSchema,
};

const transitionSchema = closedStruct(transitionFields);

export const originalInterviewIdentity = Object.freeze({ id: "original-interview", version: 1 });
export const goodbyeInterviewIdentity = Object.freeze({ id: "goodbye-interview", version: 1 });
export const questionsInterviewIdentity = Object.freeze({ id: "questions-interview", version: 1 });

const closingLimitationSchema = Schema.Literals([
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

export const originalInterviewDiagnostics = Object.freeze({
  "conversation.transition": transitionSchema,
});

export const goodbyeInterviewDiagnostics = Object.freeze({
  [closingAssessmentType]: closingAssessmentSchema,
  "conversation.transition": transitionSchema,
});

export const questionsInterviewDiagnostics = Object.freeze({
  [closingAssessmentType]: closingAssessmentSchema,
  "conversation.transition": closedStruct({
    ...transitionFields,
    questionIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
});

/** Every interview, by identity, with the records it declares. */
export const conversationModules: readonly Readonly<{
  identity: ConversationIdentity;
  diagnostics: Readonly<Record<string, Schema.Top>>;
}>[] = Object.freeze([
  { identity: originalInterviewIdentity, diagnostics: originalInterviewDiagnostics },
  { identity: goodbyeInterviewIdentity, diagnostics: goodbyeInterviewDiagnostics },
  { identity: questionsInterviewIdentity, diagnostics: questionsInterviewDiagnostics },
]);

/**
 * The declaration of an interview's closing assessment, when it assesses its closing; none for
 * an interview that has no closing or is not listed here.
 */
export function closingAssessmentOf(conversation: ConversationIdentity): Schema.Top | undefined {
  const module = conversationModules.find(
    ({ identity }) => identity.id === conversation.id && identity.version === conversation.version,
  );

  return module === undefined
    ? undefined
    : new Map(Object.entries(module.diagnostics)).get(closingAssessmentType);
}
