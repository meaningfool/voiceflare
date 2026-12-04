import { Option, Schema } from "effect";
import { serialized } from "../../worker/shared/structs.ts";

/**
 * The units a usage entry may count in: a closed list, so a new unit is a deliberate change of
 * the format. Components, providers, models and measures are free text: each provider declares
 * the ones it reports, and Runtime publishes only entries the Run's combination declares.
 */
export const runtimeUsageUnits = ["token", "character", "audio_millisecond"] as const;

export type RuntimeUsageUnit = (typeof runtimeUsageUnits)[number];

const usageName = Schema.Trim.check(Schema.isNonEmpty());

/** The result formats refuse a field they do not name. */
const strict = { onExcessProperty: "error" } as const;

const usageDeclarationFields = {
  componentRole: usageName,
  provider: usageName,
  measure: usageName,
  unit: Schema.Literals(runtimeUsageUnits),
};

export const runtimeUsageObservationSchema = Schema.Struct({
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

export const runtimeUsageObservationsSchema = Schema.Array(runtimeUsageObservationSchema).check(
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

export const runtimeUsageAggregateSchema = Schema.Struct({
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

export const failedToStartResultSchema = Schema.Struct({
  runId,
  outcome: Schema.Literal("failed_to_start"),
  endedAt: terminalTimeSchema,
  runtimeUsage: runtimeUsageAggregateSchema,
  runtimeVersion: runtimeVersionSchema,
});

export type FailedToStartResult = typeof failedToStartResultSchema.Type;

const decodeFailedToStartResult = Schema.decodeUnknownOption(
  serialized(failedToStartResultSchema),
  strict,
);

export const parseFailedToStartResult = (value: unknown): FailedToStartResult | null =>
  Option.getOrNull(decodeFailedToStartResult(value));

const runtimeStartFailureSchema = Schema.Struct({
  error: Schema.NonEmptyString,
  acceptance: Schema.Literals(["accepted", "not_accepted"]),
});

export type RuntimeStartFailure = typeof runtimeStartFailureSchema.Type;

const decodeRuntimeStartFailure = Schema.decodeUnknownOption(
  serialized(runtimeStartFailureSchema),
  strict,
);

export const parseRuntimeStartFailure = (value: unknown): RuntimeStartFailure | null =>
  Option.getOrNull(decodeRuntimeStartFailure(value));

const transcriptItemRole = Schema.Literals(["participant", "conversationAgent"]);

export const transcriptIncompleteReasonSchema = Schema.Union([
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

const storedLiveTerminalResultFields = {
  ...liveTerminalResultBaseFields,
  // Compatibility is confined to application records written before the current callback contract.
  transcriptIncompleteReasons: Schema.optional(Schema.Array(transcriptIncompleteReasonSchema)),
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

const completedReason = Schema.Literals([
  "participant_stopped",
  "timebox_reached",
  "agent_requested_end",
]);

export const interruptedResultSchema = Schema.Struct({
  ...currentLiveTerminalResultFields,
  outcome: Schema.Literal("interrupted"),
}).check(liveResultChecks);

export type InterruptedResult = typeof interruptedResultSchema.Type;

export const completedResultSchema = Schema.Struct({
  ...currentLiveTerminalResultFields,
  outcome: Schema.Literal("completed"),
  reason: completedReason,
}).check(liveResultChecks);

export type CompletedResult = typeof completedResultSchema.Type;

export const liveTerminalResultSchema = Schema.Union([
  interruptedResultSchema,
  completedResultSchema,
]);

export type LiveTerminalResult = InterruptedResult | CompletedResult;

export const runtimeTerminalResultSchema = Schema.Union([
  failedToStartResultSchema,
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

const storedRuntimeTerminalResultSchema = Schema.Union([
  failedToStartResultSchema,
  Schema.Struct({
    ...storedLiveTerminalResultFields,
    outcome: Schema.Literal("interrupted"),
  }).check(liveResultChecks),
  Schema.Struct({
    ...storedLiveTerminalResultFields,
    outcome: Schema.Literal("completed"),
    reason: completedReason,
  }).check(liveResultChecks),
]);

export type StoredRuntimeTerminalResult = typeof storedRuntimeTerminalResultSchema.Type;

const decodeStoredRuntimeTerminalResult = Schema.decodeUnknownOption(
  serialized(storedRuntimeTerminalResultSchema),
  strict,
);

export const parseStoredRuntimeTerminalResult = (
  value: unknown,
): StoredRuntimeTerminalResult | null => Option.getOrNull(decodeStoredRuntimeTerminalResult(value));

const isInterrupted = (result: RuntimeTerminalResult): result is InterruptedResult =>
  result.outcome === "interrupted";

const isCompleted = (result: RuntimeTerminalResult): result is CompletedResult =>
  result.outcome === "completed";

const isLive = (result: RuntimeTerminalResult): result is LiveTerminalResult =>
  isInterrupted(result) || isCompleted(result);

export const parseInterruptedResult = (value: unknown): InterruptedResult | null =>
  Option.getOrNull(Option.filter(decodeRuntimeTerminalResult(value), isInterrupted));

export const parseLiveTerminalResult = (value: unknown): LiveTerminalResult | null =>
  Option.getOrNull(Option.filter(decodeRuntimeTerminalResult(value), isLive));

export const parseCompletedResult = (value: unknown): CompletedResult | null =>
  Option.getOrNull(Option.filter(decodeRuntimeTerminalResult(value), isCompleted));
