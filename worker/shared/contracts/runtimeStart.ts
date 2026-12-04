import { Option, Predicate, Result, Schema, SchemaIssue } from "effect";
import { ownStruct } from "../structs.ts";
import {
  conversationSelectionSchema,
  type ConversationSelection,
} from "./conversationSelection.ts";
import { runtimeDeliveryTargetSchema, type RuntimeDeliveryTarget } from "./runtimeDelivery.ts";
import {
  runtimeConnectionExchangeSchema,
  type RuntimeConnectionExchange,
} from "./runtimeConnection.ts";

export const runtimeReasoningEffortValues = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const);

/**
 * Whether the participant may interrupt the interviewer during this Run. Every execution reads
 * it and honours it (the execution contract); a Start without it does not allow interruption.
 */
export const runtimeInterruptionValues = Object.freeze(["allowed", "not_allowed"] as const);

/** What a Start that names no interruption gets. */
export const defaultRuntimeInterruption = "not_allowed" satisfies RuntimeInterruption;

/**
 * The participant's language for the whole Run, which speech recognition uses and, on Cascade,
 * speech output too. A Start without it gets English; one naming any other language is refused
 * before any provider work.
 */
export const runtimeLanguageValues = Object.freeze(["en", "fr"] as const);

/** What a Start that names no language gets. */
export const defaultRuntimeLanguage = "en" satisfies RuntimeLanguage;

const nonBlankStringSchema = Schema.String.check(
  Schema.makeFilter((value: string) => value.trim().length > 0, { message: "must not be blank" }),
);

const trimmedNonBlankStringSchema = Schema.Trim.check(Schema.isNonEmpty());

/** A whole number within JavaScript's safe range (`Int` is bounded to safe integers). */
const safeIntegerSchema = Schema.Int;

/** The Start's formats refuse a field they do not name. */
const strict = { onExcessProperty: "error" } as const;

const interviewQuestionSchema = Schema.Struct({
  id: nonBlankStringSchema,
  text: nonBlankStringSchema,
  maxFollowUps: Schema.Literals([0, 1, 2]),
});

export const interviewDefinitionSchema = Schema.Struct({
  warmUp: nonBlankStringSchema,
  followUpPolicy: Schema.Struct({ enabled: Schema.Boolean }),
  questions: Schema.Array(interviewQuestionSchema),
  closing: nonBlankStringSchema,
}).check(
  Schema.makeFilter((definition) => {
    const questionIds = new Set<string>();

    return definition.questions.flatMap((question, index) => {
      const normalizedId = question.id.trim();
      const duplicate = questionIds.has(normalizedId);

      questionIds.add(normalizedId);

      return duplicate
        ? [{ path: ["questions", index, "id"], issue: "duplicate_question_id" }]
        : [];
    });
  }),
);

const agentInputTransportSchema = Schema.MutableJson;

// Runtime retains opaque agent-owned input; only the selected Agent interprets it.
export const interviewExecutionSchema = Schema.Struct({
  agentInput: agentInputTransportSchema,
});

export const runtimeDiagnosticsContextSchema = Schema.Struct({
  surface: Schema.optional(trimmedNonBlankStringSchema),
  environment: Schema.optional(trimmedNonBlankStringSchema),
  appResourceKind: Schema.optional(trimmedNonBlankStringSchema),
  appResourceId: Schema.optional(trimmedNonBlankStringSchema),
});

const reasoningEffortSchema = Schema.Literals(runtimeReasoningEffortValues);
const interruptionSchema = Schema.Literals(runtimeInterruptionValues);

const languageSchema = Schema.Literals(runtimeLanguageValues);

/**
 * The selected execution's settings, carried as opaque JSON: only that execution interprets
 * them, and it refuses settings it cannot prepare before any provider work. Lab sends its
 * Realtime settings here; an application may send none.
 */
const executionSettingsSchema = Schema.MutableJson;

export const runtimeStartRequestSchema = Schema.Struct({
  runId: trimmedNonBlankStringSchema,
  selection: conversationSelectionSchema,
  profile: trimmedNonBlankStringSchema,
  connection: runtimeConnectionExchangeSchema,
  execution: interviewExecutionSchema,
  createdAt: Schema.optional(safeIntegerSchema),
  startupExpiresAt: safeIntegerSchema.check(Schema.isGreaterThanOrEqualTo(0)),
  reasoningEffort: Schema.optional(Schema.NullOr(reasoningEffortSchema)),
  executionSettings: Schema.optional(executionSettingsSchema),
  interruption: Schema.optional(interruptionSchema),
  language: Schema.optional(languageSchema),
  deliveryTarget: Schema.optional(runtimeDeliveryTargetSchema),
  diagnosticsContext: Schema.optional(runtimeDiagnosticsContextSchema),
});

export type InterviewDefinition = typeof interviewDefinitionSchema.Type;

export type InterviewExecution = typeof interviewExecutionSchema.Type;

export type RuntimeReasoningEffort = typeof reasoningEffortSchema.Type;

export type ExecutionSettings = typeof executionSettingsSchema.Type;

export type RuntimeInterruption = typeof interruptionSchema.Type;

export type RuntimeLanguage = typeof languageSchema.Type;

export type RuntimeDiagnosticsContext = typeof runtimeDiagnosticsContextSchema.Type;

export type RuntimeStartRequest = typeof runtimeStartRequestSchema.Type;

export type ApplicationRuntimeStartInput = Readonly<{
  runId: string;
  selection: ConversationSelection;
  profile: string;
  connection: RuntimeConnectionExchange;
  agentInput: typeof agentInputTransportSchema.Type;
  createdAt?: number;
  startupExpiresAt: number;
  reasoningEffort?: RuntimeReasoningEffort | null;
  deliveryTarget?: RuntimeDeliveryTarget;
  diagnosticsContext?: RuntimeDiagnosticsContext;
}>;

export type LabRuntimeStartInput = Readonly<{
  runId: string;
  selection: ConversationSelection;
  profile: string;
  connection: RuntimeConnectionExchange;
  instructions?: string;
  agentInput: typeof agentInputTransportSchema.Type;
  createdAt?: number;
  startupExpiresAt: number;
  reasoningEffort?: RuntimeReasoningEffort | null;
  executionSettings?: ExecutionSettings;
  interruption?: RuntimeInterruption;
  language?: RuntimeLanguage;
  deliveryTarget?: RuntimeDeliveryTarget;
  diagnosticsContext?: RuntimeDiagnosticsContext;
}>;

export type RuntimeStartParseResult =
  | Readonly<{
      ok: true;
      value: RuntimeStartRequest;
    }>
  | Readonly<{
      ok: false;
      error: RuntimeStartError;
    }>;

export type RuntimeStartError =
  | "invalid_runtime_start_request"
  | "missing_run_id"
  | "missing_execution"
  | "invalid_execution"
  | "invalid_configured_interview"
  | "invalid_event_name"
  | "invalid_interview_definition"
  | "invalid_question"
  | "duplicate_question_id"
  | "blank_raw_instructions"
  | "invalid_reasoning_effort"
  | "invalid_execution_settings"
  | "invalid_interruption"
  | RuntimeLanguageRefusal
  | "invalid_runtime_timestamp"
  | "invalid_startup_expiry"
  | "invalid_diagnostics_context";

/**
 * The refusal of a Start's language: `unsupported_language:` and the language when the value is
 * shaped as a language tag, such as `unsupported_language:de`; `invalid_language` otherwise.
 */
export type RuntimeLanguageRefusal = `unsupported_language:${string}` | "invalid_language";

/** A language tag's shape: BCP 47's letters, digits and hyphens, at most 35 characters. */
const languageTagPattern = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;

function languageRefusal<Value>(value: Value): RuntimeLanguageRefusal {
  return typeof value === "string" && value.length <= 35 && languageTagPattern.test(value)
    ? `unsupported_language:${value}`
    : "invalid_language";
}

const decodeInterviewDefinition = Schema.decodeUnknownOption(interviewDefinitionSchema, strict);

export const parseInterviewDefinition = (value: unknown): InterviewDefinition | null =>
  Option.getOrNull(decodeInterviewDefinition(value));

const decodeInterviewExecution = Schema.decodeUnknownOption(interviewExecutionSchema, strict);

export const parseInterviewExecution = (value: unknown): InterviewExecution | null =>
  Option.getOrNull(decodeInterviewExecution(value));

/**
 * The Start's objects whose fields must be their own: an inherited field, named by the contract
 * or not, is never part of a Start. Each is reported at its path, as the Start's decode would
 * report the field.
 */
const ownRuntimeStartFields = Schema.makeFilter((start) => {
  if (!Predicate.isObject(start)) return undefined;

  const nested = (field: string) =>
    Predicate.hasProperty(start, field) ? [{ source: start[field], path: [field] }] : [];

  return [
    { source: start, path: [] },
    ...nested("execution"),
    ...nested("connection"),
    ...nested("diagnosticsContext"),
  ].flatMap(({ source, path }) => {
    const inherited: { path: string[]; issue: string }[] = [];

    if (Predicate.isObject(source))
      for (const field in source)
        if (!Object.hasOwn(source, field))
          inherited.push({ path: [...path, field], issue: "must be an own property" });

    return inherited;
  });
});

const decodeOwnRuntimeStartRequest = Schema.decodeUnknownResult(
  Schema.Unknown.check(ownRuntimeStartFields).pipe(Schema.decodeTo(runtimeStartRequestSchema)),
  strict,
);

/** Every issue of a Start that does not decode, each at its path, to name the refusal. */
const decodeRuntimeStartRequestIssues = Schema.decodeUnknownResult(runtimeStartRequestSchema, {
  ...strict,
  errors: "all",
});

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * The fields of a Start that does not decode that name its refusal: whether it has its own
 * execution, and the language it asked for. None when the Start is not an object.
 */
const decodeRefusedStart = Schema.decodeUnknownOption(
  ownStruct({
    execution: Schema.optionalKey(Schema.Unknown),
    language: Schema.optionalKey(Schema.Unknown),
  }),
);

export const parseRuntimeStartRequest = (value: unknown): RuntimeStartParseResult => {
  const decoded = decodeOwnRuntimeStartRequest(value);

  if (Result.isSuccess(decoded)) return { ok: true, value: decoded.success };

  const invalid = decodeRuntimeStartRequestIssues(value);

  return {
    ok: false,
    error: Result.isSuccess(invalid)
      ? "invalid_runtime_start_request"
      : mapRuntimeStartSchemaError(
          decodeRefusedStart(value),
          formatIssues(invalid.failure.issue).issues,
        ),
  };
};

export type ConfiguredInterviewExecutionInput = Readonly<{
  agentInput: typeof agentInputTransportSchema.Type;
}>;

export function buildConfiguredInterviewExecution(
  input: ConfiguredInterviewExecutionInput,
): InterviewExecution {
  const parsed = parseInterviewExecution({
    agentInput: input.agentInput,
  });

  if (parsed === null) {
    throw new Error("invalid_configured_interview");
  }

  return parsed;
}

export function buildRawInstructionsExecution(
  instructions: string,
  agentInput?: typeof agentInputTransportSchema.Type,
): InterviewExecution {
  if (instructions.trim().length === 0) throw new Error("blank_raw_instructions");

  if (
    agentInput !== undefined &&
    (agentInput === null || typeof agentInput !== "object" || Array.isArray(agentInput))
  )
    throw new Error("invalid_execution");

  const parsed = parseInterviewExecution({
    agentInput: { ...agentInput, instructions },
  });

  if (parsed === null) {
    throw new Error("blank_raw_instructions");
  }

  return parsed;
}

export function buildApplicationRuntimeStartRequest(
  input: ApplicationRuntimeStartInput,
): RuntimeStartRequest {
  return buildRuntimeStartRequest({
    ...input,
    execution: buildConfiguredInterviewExecution(input),
  });
}

export function buildLabRuntimeStartRequest(input: LabRuntimeStartInput): RuntimeStartRequest {
  return buildRuntimeStartRequest({
    ...input,
    execution: buildConfiguredInterviewExecution({ agentInput: input.agentInput }),
  });
}

export const isReasoningEffort: (value: unknown) => value is RuntimeReasoningEffort =
  Schema.is(reasoningEffortSchema);

type RuntimeStartBuilderInput = Readonly<{
  runId: string;
  selection: ConversationSelection;
  profile: string;
  connection: RuntimeConnectionExchange;
  execution: InterviewExecution;
  createdAt?: number;
  startupExpiresAt: number;
  reasoningEffort?: RuntimeReasoningEffort | null;
  executionSettings?: ExecutionSettings;
  interruption?: RuntimeInterruption;
  language?: RuntimeLanguage;
  deliveryTarget?: RuntimeDeliveryTarget;
  diagnosticsContext?: RuntimeDiagnosticsContext;
}>;

type MutableRuntimeStartRequest = {
  -readonly [Key in keyof RuntimeStartRequest]: RuntimeStartRequest[Key];
};

function buildRuntimeStartRequest(input: RuntimeStartBuilderInput): RuntimeStartRequest {
  const candidate: MutableRuntimeStartRequest = {
    runId: input.runId,
    selection: input.selection,
    profile: input.profile,
    connection: input.connection,
    execution: input.execution,
    startupExpiresAt: input.startupExpiresAt,
  };

  if (input.createdAt !== undefined) candidate.createdAt = input.createdAt;

  if (input.startupExpiresAt !== undefined) candidate.startupExpiresAt = input.startupExpiresAt;

  if (input.reasoningEffort !== undefined) candidate.reasoningEffort = input.reasoningEffort;

  if (input.executionSettings !== undefined) candidate.executionSettings = input.executionSettings;

  if (input.interruption !== undefined) candidate.interruption = input.interruption;

  if (input.language !== undefined) candidate.language = input.language;

  if (input.deliveryTarget !== undefined) candidate.deliveryTarget = input.deliveryTarget;

  if (input.diagnosticsContext !== undefined) {
    candidate.diagnosticsContext = input.diagnosticsContext;
  }

  const parsed = parseRuntimeStartRequest(candidate);

  if (!parsed.ok) {
    throw new Error(parsed.error);
  }

  return parsed.value;
}

type RuntimeStartSchemaIssue = Readonly<{
  path?: ReadonlyArray<PropertyKey | Readonly<{ key: PropertyKey }>> | undefined;
}>;

/** The Start's own fields: an issue under any other first key is a field the Start does not name. */
const runtimeStartFields: ReadonlySet<PropertyKey> = new Set(
  Object.keys(runtimeStartRequestSchema.fields),
);

function issueField(issue: RuntimeStartSchemaIssue): PropertyKey | undefined {
  const [first] = issue.path ?? [];

  return Predicate.isObject(first) ? first.key : first;
}

function mapRuntimeStartSchemaError(
  refused: Option.Option<Readonly<{ execution?: unknown; language?: unknown }>>,
  issues: readonly RuntimeStartSchemaIssue[],
): RuntimeStartError {
  if (Option.isNone(refused)) {
    return "invalid_runtime_start_request";
  }

  const start = refused.value;

  if (
    issues.some((issue) => {
      const field = issueField(issue);

      return field !== undefined && !runtimeStartFields.has(field);
    })
  ) {
    return "invalid_runtime_start_request";
  }

  if (hasIssueAt(issues, "runId")) {
    return "missing_run_id";
  }

  if (hasIssueAt(issues, "reasoningEffort")) {
    return "invalid_reasoning_effort";
  }

  if (hasIssueAt(issues, "executionSettings")) return "invalid_execution_settings";

  if (hasIssueAt(issues, "interruption")) return "invalid_interruption";

  if (hasIssueAt(issues, "language")) return languageRefusal(start.language);

  if (!Object.hasOwn(start, "execution")) {
    return "missing_execution";
  }

  if (hasIssueAt(issues, "execution")) {
    return "invalid_execution";
  }

  if (hasIssueAt(issues, "createdAt")) {
    return "invalid_runtime_timestamp";
  }

  if (hasIssueAt(issues, "diagnosticsContext")) {
    return "invalid_diagnostics_context";
  }

  if (hasIssueAt(issues, "startupExpiresAt")) return "invalid_startup_expiry";

  return "invalid_runtime_start_request";
}

function hasIssueAt(issues: readonly RuntimeStartSchemaIssue[], field: string): boolean {
  return issues.some((issue) => issueField(issue) === field);
}
