import { Option, Schema } from "effect";
import { serialized } from "../../worker/shared/structs.ts";

/**
 * The units a usage entry may count in: a closed list, so a new unit is a deliberate change of
 * the format. Components, providers, models and measures are free text: each provider declares
 * the ones it reports, and Runtime publishes only entries the Run's combination declares.
 */
export const runtimeUsageUnits = ["token", "character", "audio_millisecond"] as const;

const usageName = Schema.Trim.check(Schema.isNonEmpty());

/** The result formats refuse a field they do not name. */
const strict = { onExcessProperty: "error" } as const;

const usageDeclarationFields = {
  componentRole: usageName,
  provider: usageName,
  measure: usageName,
  unit: Schema.Literals(runtimeUsageUnits),
};

const runtimeUsageObservationSchema = Schema.Struct({
  ...usageDeclarationFields,
  model: usageName,
  quantity: Schema.Int.check(Schema.isGreaterThan(0)),
});

export type RuntimeUsageObservation = typeof runtimeUsageObservationSchema.Type;

/**
 * One kind of usage entry a provider reports, which a combination publishes: its component,
 * provider, measure and unit. The model is not declared: each entry names the model that served
 * it.
 */
export const usageDeclarationSchema = Schema.Struct(usageDeclarationFields);

export type UsageDeclaration = typeof usageDeclarationSchema.Type;

const runtimeUsageObservationsSchema = Schema.Array(runtimeUsageObservationSchema).check(
  Schema.makeFilter(
    (observations) => {
      const keys = observations.map((item) =>
        [item.componentRole, item.provider, item.model, item.measure, item.unit].join(":"),
      );

      return keys.every((key, index) => {
        const previousKey = keys[index - 1];

        return previousKey === undefined || key > previousKey;
      });
    },
    { message: "Runtime usage observations must be unique and deterministically ordered." },
  ),
);

const runtimeUsageAggregateSchema = Schema.Struct({
  completeness: Schema.Literals(["complete", "incomplete"]),
  observations: runtimeUsageObservationsSchema,
});

export type RuntimeUsageAggregate = typeof runtimeUsageAggregateSchema.Type;

export const completeEmptyRuntimeUsage: RuntimeUsageAggregate = {
  completeness: "complete",
  observations: [],
};

/**
 * The version of the Runtime that accepted the Run, null when the platform named none (#1273).
 * A Runtime released before #1273 sends no version, and results stored before it hold none.
 */
const runtimeVersionSchema = Schema.optional(Schema.NullOr(Schema.String));

const runId = Schema.Trim.check(Schema.isNonEmpty());

const terminalTimeSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * A result that cannot vouch that the Run went live, under its outcome: it carries no live field.
 * A decoded result keeps this order of fields.
 */
const notLiveResultSchema = <const Outcome extends string>(outcome: Outcome) =>
  Schema.Struct({
    runId,
    outcome: Schema.Literal(outcome),
    endedAt: terminalTimeSchema,
    runtimeUsage: runtimeUsageAggregateSchema,
    runtimeVersion: runtimeVersionSchema,
  });

/** A Run that never went live. */
const failedToStartResultSchema = notLiveResultSchema("failed_to_start");

/**
 * A Run whose stored state Runtime lost once the Run got its provider call, or may have: whether it
 * went live, and what was said, are unknown. It ended when Runtime stored the loss, and its usage is
 * incomplete.
 */
const lostResultSchema = notLiveResultSchema("lost");

const transcriptItemRole = Schema.Literals(["participant", "conversationAgent"]);

const transcriptIncompleteReasonSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("eligible_transcript_item_pending"),
    itemId: Schema.Trim.check(Schema.isNonEmpty()),
    role: transcriptItemRole,
  }),
  Schema.Struct({
    kind: Schema.Literal("eligible_transcript_item_failed"),
    itemId: Schema.Trim.check(Schema.isNonEmpty()),
    role: transcriptItemRole,
  }),
  Schema.Struct({ kind: Schema.Literal("final_input_unresolved") }),
  Schema.Struct({ kind: Schema.Literal("conversation_evidence_gap") }),
  Schema.Struct({
    kind: Schema.Literal("closing_response_inventory_unresolved"),
    responseId: Schema.Trim.check(Schema.isNonEmpty()),
  }),
]);

export type TranscriptIncompleteReason = typeof transcriptIncompleteReasonSchema.Type;

const liveTerminalResultBaseFields = {
  runId,
  liveAt: terminalTimeSchema,
  endedAt: terminalTimeSchema,
  transcriptSnapshot: Schema.Struct({
    revision: terminalTimeSchema,
    digest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
    turnCount: terminalTimeSchema,
  }),
  transcriptCompleteness: Schema.Literals(["complete", "incomplete"]),
  runtimeUsage: runtimeUsageAggregateSchema,
  runtimeVersion: runtimeVersionSchema,
};

const currentLiveTerminalResultFields = {
  ...liveTerminalResultBaseFields,
  transcriptIncompleteReasons: Schema.Array(transcriptIncompleteReasonSchema),
};

type LiveResultChecked = Readonly<{
  liveAt: number;
  endedAt: number;
  transcriptCompleteness: "complete" | "incomplete";
  transcriptIncompleteReasons?: readonly TranscriptIncompleteReason[] | undefined;
}>;

/**
 * A complete Transcript carries no incomplete reason and an incomplete one at least one, and a
 * live result does not end before it went live.
 */
const liveResultChecks = Schema.makeFilter((result: LiveResultChecked) => {
  const reasons = result.transcriptIncompleteReasons;
  const issues: Array<{ path: ReadonlyArray<PropertyKey>; issue: string }> = [];

  if (result.transcriptCompleteness === "complete" && reasons !== undefined && reasons.length > 0)
    issues.push({
      path: ["transcriptIncompleteReasons"],
      issue: "A complete Transcript cannot carry incomplete reasons.",
    });

  if (
    result.transcriptCompleteness === "incomplete" &&
    reasons !== undefined &&
    reasons.length === 0
  )
    issues.push({
      path: ["transcriptIncompleteReasons"],
      issue: "An incomplete Transcript must carry at least one reason.",
    });

  if (result.endedAt < result.liveAt)
    issues.push({ path: ["endedAt"], issue: "A live result cannot end before it went live." });

  return issues;
});

const completedReasons = ["participant_stopped", "timebox_reached", "agent_requested_end"] as const;

const completedReason = Schema.Literals(completedReasons);

/**
 * The end reason of an interrupted Run, as Runtime's completion names it: a participant who left
 * (`participant_disconnected`), a participant who never spoke within the silence limit the Start
 * set (`participant_silent`), a failure (`runtime_failed`), or the reason a closing kept when a
 * provider failure ended it. A Runtime released before it names none, and results stored before
 * it hold none.
 */
const interruptedReason = Schema.Literals([
  ...completedReasons,
  "participant_disconnected",
  "runtime_failed",
  "participant_silent",
]);

const interruptedResultSchema = Schema.Struct({
  ...currentLiveTerminalResultFields,
  outcome: Schema.Literal("interrupted"),
  reason: Schema.optionalKey(interruptedReason),
}).check(liveResultChecks);

const completedResultSchema = Schema.Struct({
  ...currentLiveTerminalResultFields,
  outcome: Schema.Literal("completed"),
  reason: completedReason,
}).check(liveResultChecks);

export const runtimeTerminalResultSchema = Schema.Union([
  failedToStartResultSchema,
  lostResultSchema,
  interruptedResultSchema,
  completedResultSchema,
]);

export type RuntimeTerminalResult = typeof runtimeTerminalResultSchema.Type;

const decodeRuntimeTerminalResult = Schema.decodeUnknownOption(
  serialized(runtimeTerminalResultSchema),
  strict,
);

export const parseRuntimeTerminalResult = (value: unknown): RuntimeTerminalResult | null =>
  Option.getOrNull(decodeRuntimeTerminalResult(value));
