/**
 * The payload schemas of the kinds of record the host writes itself to a Run's diagnostic log, the
 * conversation's included, which the diagnostic catalog declares (`diagnosticCatalog.ts`) alongside
 * an execution's and the voice Gate's. Readers of the log decode its rows with them.
 *
 * Piece: host
 * Implements: none
 * I/O: none
 */
import { Schema } from "effect";
import {
  closingAssessmentType,
  conversationPositionSchema,
  providerLedDiagnostics,
} from "../../shared/contracts/conversationRecords.ts";
import { startupObservationSchema } from "../../shared/contracts/startupDiagnostics.ts";
import { decisionSchema } from "../designs/api/decision.ts";
import { deliveryFailureCode } from "./delivery.ts";
import { unavailableReason } from "./errors.ts";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const time = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const identity = Schema.Struct({ id: Schema.String, version: Schema.Int });
const optionalText = Schema.optional(Schema.String);

/**
 * Where a failure came from, as `runtime.live_degraded` names it: the Run controller, the
 * provider, or an execution, by its own name, such as `realtime_execution`.
 */
const degradationSource = Schema.Union([
  Schema.Literals(["runtime_controller", "provider"]),
  Schema.TemplateLiteral([Schema.String, "_execution"]),
]);

/**
 * The version a stored row claims, as the store reads it without trusting the row: a whole number,
 * `unknown` when it names none, or `invalid` when it names anything else (`claimedVersion`).
 */
const claimedVersion = Schema.String.check(Schema.isPattern(/^(?:unknown|invalid|-?\d{1,16})$/u));

/**
 * Why a pass's state write failed, classified: the SQLite result code the storage's failure names,
 * such as `sqlite_full`, or `storage_write_failed`; never the failure's own words.
 */
const writeFailure = Schema.String.check(
  Schema.isPattern(/^(?:storage_write_failed|sqlite_[a-z_]{1,40})$/u),
);

/**
 * A tool's name as a tool call's record names it: one the Run's design declared, whose names are
 * code-like (`designs/api/design.ts`), or `undeclared` for any other the model called.
 */
const toolName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/u));

/** One provider message whose fragments arrived but which never closed, such as a transcript. */
const unclosedFragments = Schema.Struct({
  providerEventType: Schema.String,
  itemId: optionalText,
  responseId: optionalText,
  firstFragmentAt: time,
  fragmentCount: Schema.Int.check(Schema.isGreaterThan(0)),
});

/** The fragments of one provider message the Run never saw close, as the execution's part keeps them. */
export type UnclosedFragments = typeof unclosedFragments.Type;

/** What one pass filed in the Record, by kind, with the id it names when it names one. */
const filed = Schema.Struct({
  kind: Schema.Literals([
    "participant_commit",
    "participant_text",
    "agent_words",
    "agent_text",
    "tool_call",
    "usage",
    "restart",
    "final_input",
    "cut",
    "warning",
    "design_fault",
    "ended",
  ]),
  id: Schema.NullOr(Schema.String),
});

export type FiledEntry = typeof filed.Type;

/** One command a pass sent its execution's drivers, with the id it carries when it has one. */
const command = Schema.Struct({ command: Schema.String, id: Schema.NullOr(Schema.String) });

export type SentCommand = typeof command.Type;

const conversationTransition = providerLedDiagnostics["conversation.transition"];

/** Where the conversation stood, or moved to, as a tool call's record names it. */
const position = Schema.NullOr(conversationPositionSchema);

const toolCall = {
  toolName,
  toolCallId: Schema.NullOr(Schema.NonEmptyString),
  responseId: Schema.NullOr(Schema.NonEmptyString),
  argumentsBytes: Schema.NullOr(count),
  state: position,
};

/** A tool call the model made, and what the Run did with it (`toolOutcome` in `hostedRun.ts`). */
const toolCallHandled = Schema.Union([
  Schema.Struct({ ...toolCall, outcome: Schema.Literal("transitioned"), to: position }),
  Schema.Struct({
    ...toolCall,
    outcome: Schema.Literal("ignored"),
    reason: Schema.Literals(["no_transition", "not_accepted", "out_of_scope", "not_interpreted"]),
  }),
]);

/** The payload schemas of the kinds the host records itself, the conversation's included. */
export const hostDiagnostics = {
  "run.started": Schema.Struct({
    combination: Schema.Struct({ conversation: identity, execution: identity }),
    contract: Schema.String,
    requested: Schema.Struct({
      interruption: Schema.NullOr(Schema.String),
      /** The language tag as the Start sent it. */
      language: Schema.String,
      /** The execution's settings as the Start sent them, opaque to the Runtime. */
      executionSettings: Schema.Json,
    }),
    limits: Schema.Struct({
      timeLimitMs: count,
      closingAllowanceMs: count,
      /** The silence limit the Start set, or null when it set none. */
      silenceLimitMs: Schema.NullOr(count),
      startupExpiresAt: time,
    }),
    /** The Worker's version, from Cloudflare's version metadata; null where none is bound. */
    runtimeVersion: Schema.NullOr(Schema.String),
    /** The SHA-256 of the opening view's instructions, never their text. */
    instructionsFingerprint: Schema.NullOr(Schema.String),
    /** What the application named the Run after, from the Start's diagnostics context. */
    application: Schema.Struct({
      surface: optionalText,
      environment: optionalText,
      appResourceKind: optionalText,
      appResourceId: optionalText,
    }),
    /** The bytes the Run's creation stored. */
    bytes: count,
  }),
  "run.restarted": Schema.Struct({
    phase: Schema.String,
    workerVersion: Schema.NullOr(Schema.String),
  }),
  "run.stored_state_undecodable": Schema.Struct({
    kind: Schema.String,
    version: claimedVersion,
    /** Why its codec refused it: the paths and the shapes it expected, never the row's values. */
    reason: Schema.String,
    /** Whether the Run's delivery had settled before: a wake with nothing left to tell. */
    settled: Schema.Boolean,
  }),
  "run.write_failed": Schema.Struct({ message: writeFailure }),
  "run.participant_speech_ignored": Schema.Struct({
    commitId: Schema.String,
    step: Schema.String,
  }),
  "run.pass": Schema.Struct({
    event: Schema.NullOr(Schema.String),
    /** The provider's id for the message the pass handled; null when it gives none, or no message. */
    eventId: Schema.NullOr(Schema.String),
    stages: Schema.Array(Schema.Literals(["S1", "S2", "S3", "S4", "S5"])),
    wrote: Schema.Boolean,
    bytes: count,
    commands: Schema.Array(command),
    filed: Schema.Array(filed),
    phase: Schema.String,
    phaseChanged: Schema.Boolean,
  }),
  "run.summary": Schema.Struct({
    passes: count,
    driverMessages: count,
    saves: count,
    savedBytes: count,
    largestSave: count,
    /** The SQLite rows the saves wrote, as the storage counted them; the records' are left out. */
    sqlRowsWritten: count,
    alarmRequests: count,
    procedureGapCount: count,
    procedureGaps: Schema.Array(
      Schema.Struct({ procedure: Schema.String, gapMs: Schema.Int, saves: Schema.Int }),
    ),
    /**
     * What became of the records before this one, whichever log takes them: those it emitted, those
     * whose emission failed, and those it dropped past a limit of its own.
     */
    diagnosticLog: Schema.Struct({
      emittedRecords: count,
      failedEmissions: count,
      droppedRecords: count,
    }),
    unclosedFragments: Schema.optional(Schema.Array(unclosedFragments)),
  }),
  "runtime.startup": startupObservationSchema,
  "runtime.start_failed": Schema.Struct({
    source: Schema.Literal("runtime_controller"),
    runId: Schema.String,
    operation: Schema.Literal("connection"),
    exchangeId: Schema.String,
    error: Schema.String,
    status: Schema.Int,
    failure: Schema.Literals(["refusal", "defect"]),
    acceptance: Schema.Literals(["accepted", "not_accepted", "unresolved"]),
    stage: Schema.String,
    /**
     * Why an application was unavailable for the Start's authorization, in Runtime's own codes. Any
     * other failure has none: its code says all a record may, and a defect's own words never reach
     * it.
     */
    message: Schema.optional(unavailableReason),
  }),
  "runtime.live_degraded": Schema.Struct({
    source: degradationSource,
    errorText: Schema.String,
    code: optionalText,
    degradationKind: Schema.String,
    sessionId: optionalText,
  }),
  "runtime.publication_blocked": Schema.Struct({
    disposition: Schema.Literal("blocked_nonretryable_callback"),
    error: Schema.NullOr(deliveryFailureCode),
    source: Schema.Literal("runtime_controller"),
  }),
  "runtime.publication_expired": Schema.Struct({
    cutoffAt: time,
    attemptCount: count,
    lastError: Schema.NullOr(deliveryFailureCode),
    source: Schema.Literal("runtime_controller"),
  }),
  "runtime.tool_call_handled": toolCallHandled,
  "conversation.transition": conversationTransition,
  /** A turn decision, as the design made it and the Run checked it (`designs/api/decision.ts`). */
  "conversation.decision": decisionSchema,
  [closingAssessmentType]: providerLedDiagnostics[closingAssessmentType],
};
