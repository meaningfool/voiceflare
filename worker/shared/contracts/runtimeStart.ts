import { Option, Predicate, Result, Schema, SchemaIssue } from "effect";
import { ownStruct } from "../structs.ts";
import { conversationSelectionSchema } from "./conversationSelection.ts";
import { invalidLanguageRefusal, languageTagSchema } from "./languages.ts";
import { runtimeConnectionExchangeSchema } from "./runtimeConnection.ts";

/**
 * Whether the participant may interrupt the agent during this Run. Every execution reads
 * it and honours it (the execution contract); a Start without it does not allow interruption.
 */
const runtimeInterruptionValues = Object.freeze(["allowed", "not_allowed"] as const);

const trimmedNonBlankStringSchema = Schema.Trim.check(Schema.isNonEmpty());

/** A whole number within JavaScript's safe range (`Int` is bounded to safe integers). */
const safeIntegerSchema = Schema.Int;

/** The Start's formats refuse a field they do not name. */
const strict = { onExcessProperty: "error" } as const;

const agentInputTransportSchema = Schema.MutableJson;

// Runtime retains opaque agent-owned input; only the selected Agent interprets it.
const runtimeStartExecutionSchema = Schema.Struct({
  agentInput: agentInputTransportSchema,
});

const runtimeDiagnosticsContextSchema = Schema.Struct({
  surface: Schema.optional(trimmedNonBlankStringSchema),
  environment: Schema.optional(trimmedNonBlankStringSchema),
  appResourceKind: Schema.optional(trimmedNonBlankStringSchema),
  appResourceId: Schema.optional(trimmedNonBlankStringSchema),
});

const interruptionSchema = Schema.Literals(runtimeInterruptionValues);

/** The longest silence limit a Start may set: one day, in milliseconds. */
const maxSilenceLimitMs = 86_400_000;

/**
 * The silence limit, in whole milliseconds from 1 to one day: how long a live Run waits for the
 * participant's first speech before it ends with `participant_silent`. It stops applying once the
 * participant first speaks, and the time limit still applies.
 */
const silenceLimitSchema = safeIntegerSchema.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(maxSilenceLimitMs),
);

/**
 * The selected execution's settings, carried as opaque JSON: only that execution interprets
 * them, and it refuses settings it cannot prepare before any provider work. Every Start names
 * them, each setting its execution declares included, as the catalog's `executionSettings`
 * describes them: Runtime picks none on the caller's behalf.
 */
const executionSettingsSchema = Schema.MutableJson;

const runtimeStartRequestSchema = Schema.Struct({
  runId: trimmedNonBlankStringSchema,
  selection: conversationSelectionSchema,
  profile: trimmedNonBlankStringSchema,
  connection: runtimeConnectionExchangeSchema,
  execution: runtimeStartExecutionSchema,
  createdAt: Schema.optional(safeIntegerSchema),
  startupExpiresAt: safeIntegerSchema.check(Schema.isGreaterThanOrEqualTo(0)),
  executionSettings: executionSettingsSchema,
  interruption: Schema.optional(interruptionSchema),
  /**
   * Optional: when set, a live Run in which the participant has not started speaking within this
   * many milliseconds ends with `participant_silent`. The limit starts when the Run enters `live`,
   * not at Start. Speech spoken over the agent while interruption is not allowed is ignored and
   * does not count as speaking. A Start without it behaves as before, and never receives that end
   * reason.
   */
  silenceLimitMs: Schema.optional(silenceLimitSchema),
  /**
   * The participant's language for the whole Run, as a language tag: Runtime checks its syntax,
   * and the selected execution whether its providers support it, before any provider work.
   */
  language: languageTagSchema,
  diagnosticsContext: Schema.optional(runtimeDiagnosticsContextSchema),
});

export type RuntimeStartExecution = typeof runtimeStartExecutionSchema.Type;

export type RuntimeDiagnosticsContext = typeof runtimeDiagnosticsContextSchema.Type;

export type RuntimeStartRequest = typeof runtimeStartRequestSchema.Type;

export type RuntimeStartParseResult =
  | Readonly<{
      ok: true;
      value: RuntimeStartRequest;
    }>
  | Readonly<{
      ok: false;
      error: RuntimeStartError;
    }>;

type RuntimeStartError =
  | "invalid_runtime_start_request"
  | "missing_run_id"
  | "missing_execution"
  | "invalid_execution"
  | "invalid_execution_settings"
  | "invalid_interruption"
  | "invalid_silence_limit"
  | typeof invalidLanguageRefusal
  | "invalid_runtime_timestamp"
  | "invalid_startup_expiry"
  | "invalid_diagnostics_context";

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
 * The field of a Start that does not decode that names its refusal: whether it has its own
 * execution. None when the Start is not an object.
 */
const decodeRefusedStart = Schema.decodeUnknownOption(
  ownStruct({ execution: Schema.optionalKey(Schema.Unknown) }),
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
  refused: Option.Option<Readonly<{ execution?: unknown }>>,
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

  if (hasIssueAt(issues, "executionSettings")) return "invalid_execution_settings";

  if (hasIssueAt(issues, "interruption")) return "invalid_interruption";

  if (hasIssueAt(issues, "silenceLimitMs")) return "invalid_silence_limit";

  // A missing language, or one that is no language tag, such as `english`.
  if (hasIssueAt(issues, "language")) return invalidLanguageRefusal;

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
