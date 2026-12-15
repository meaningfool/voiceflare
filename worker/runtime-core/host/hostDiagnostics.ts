/**
 * The payload schemas of the kinds of record the host writes itself to a Run's diagnostic log, the
 * conversation's included, which the diagnostic catalog declares (`diagnosticCatalog.ts`) alongside
 * an execution's and the voice Gate's. Readers of the log decode its rows with them.
 *
 * Piece: host
 * Implements: D15
 * I/O: none
 */
import { Schema } from "effect";
import {
  closingAssessmentType,
  conversationPositionSchema,
  providerLedDiagnostics,
} from "../../shared/contracts/conversationRecords.ts";
import { startupObservationSchema } from "../../shared/contracts/startupDiagnostics.ts";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const time = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const duration = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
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

/** One provider message whose fragments arrived but which never closed, such as OpenAI's. */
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
  toolName: Schema.String,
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
      reasoningEffort: Schema.NullOr(Schema.String),
      interruption: Schema.NullOr(Schema.String),
      language: Schema.NullOr(Schema.String),
      /** The execution's settings as the Start sent them, opaque to the Runtime. */
      executionSettings: Schema.NullOr(Schema.Json),
    }),
    limits: Schema.Struct({
      timeLimitMs: count,
      closingAllowanceMs: count,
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
    version: Schema.String,
    reason: Schema.String,
  }),
  "run.write_failed": Schema.Struct({ message: Schema.String }),
  "run.participant_speech_ignored": Schema.Struct({
    commitId: Schema.String,
    step: Schema.String,
  }),
  /**
   * A live participant turn that counted, paired with the first audio of the agent's reply that
   * followed it (`turnTiming.ts`): ids, the step and times only, never words.
   */
  "run.turn_timing": Schema.Struct({
    commitId: Schema.String,
    /** The reply's output, as its execution names its first audio (`firstAudioOutput`). */
    outputId: Schema.String,
    step: Schema.String,
    turnEndedAt: time,
    firstOutputAt: time,
    /** `firstOutputAt - turnEndedAt`, never below 0. */
    latencyMs: duration,
  }),
  "run.pass": Schema.Struct({
    event: Schema.NullOr(Schema.String),
    /** OpenAI's event_id of the message the pass handled; null for any other event. */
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
    alarmRequests: count,
    procedureGapCount: count,
    procedureGaps: Schema.Array(
      Schema.Struct({ procedure: Schema.String, gapMs: Schema.Int, saves: Schema.Int }),
    ),
    /** The rows the log holds before this one, its failed writes and its dropped records. */
    diagnosticLog: Schema.Struct({
      rowsWritten: count,
      failedWrites: count,
      droppedRecords: count,
    }),
    unclosedFragments: Schema.optional(Schema.Array(unclosedFragments)),
    /** The Run's `run.turn_timing` latencies, rolled up; present only when a turn was timed. */
    turnLatency: Schema.optional(
      Schema.Struct({
        count: Schema.Int.check(Schema.isGreaterThan(0)),
        medianMs: duration,
        maxMs: duration,
      }),
    ),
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
    /** A defect's message, or why an application gave its authorization no answer. */
    message: optionalText,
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
    error: Schema.NullOr(Schema.String),
    source: Schema.Literal("runtime_controller"),
  }),
  "runtime.publication_expired": Schema.Struct({
    cutoffAt: time,
    attemptCount: count,
    lastError: Schema.NullOr(Schema.String),
    source: Schema.Literal("runtime_controller"),
  }),
  "runtime.tool_call_handled": toolCallHandled,
  "conversation.transition": conversationTransition,
  [closingAssessmentType]: providerLedDiagnostics[closingAssessmentType],
};
