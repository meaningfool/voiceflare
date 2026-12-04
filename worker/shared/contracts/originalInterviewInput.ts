import { Schema } from "effect";
import { serialized } from "../structs.ts";

/**
 * Original interview's input format, `original-interview-input/v1`, as an application stores and
 * sends it. It is package 7's Original input contract
 * (`worker/conversations/originalInterview.ts` until #1080), with one addition: the optional
 * `maximumClosingDurationMs`, the closing's cap, which the Runtime's Original design reads as 45 s
 * when it is absent (#1227). The Runtime's Original design accepts its
 * literal instructions only and refuses a provider prompt reference, which nothing sends
 * (`worker/interview/designs/original/design.ts`, D24).
 */
const text = Schema.String.check(
  Schema.makeFilter((value: string) => value.trim().length > 0, { expected: "a non-blank text" }),
);

const duration = Schema.Int.check(Schema.isGreaterThan(0));

const referenceSchema = Schema.Struct({
  id: text,
  version: Schema.optionalKey(text),
  variables: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  ),
});

const instructionsSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("literal"), text }),
  Schema.Struct({
    kind: Schema.Literal("provider_prompt"),
    reference: referenceSchema,
    supplementalText: Schema.String,
  }),
]);

const interviewingInputSchema = Schema.Struct({
  instructions: instructionsSchema,
  toolDescriptions: Schema.Struct({ finish_interview: text }),
});

export const interviewAgentInputSchema = Schema.Struct({
  contract: Schema.Literal("original-interview-input/v1"),
  interviewingDurationMs: duration,
  interviewing: interviewingInputSchema,
  /** The closing's cap; absent, the Runtime uses 45 s. */
  maximumClosingDurationMs: Schema.optionalKey(duration),
});

export type InterviewAgentInput = typeof interviewAgentInputSchema.Type;

/** The input read from its JSON copy, refusing a field the format does not name. */
export const decodeInterviewAgentInput = Schema.decodeUnknownSync(
  serialized(interviewAgentInputSchema),
  { onExcessProperty: "error" },
);
