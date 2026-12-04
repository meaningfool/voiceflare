/**
 * The diagnostic catalog: every kind of record a Run's diagnostic log holds, declared once, with
 * its payload's schema and its version (`docs/plans/runtime-diagnostics.md`, slice 2). The log is
 * closed: recording a kind this catalog does not declare, or a payload its schema does not
 * accept, fails type-checking (`DiagnosticPayload`). A payload holds no participant's words and
 * no prompt text.
 *
 * The catalog lists every kind with its version and what one record says. The payload schemas of
 * the kinds the host records itself are declared here (`hostDiagnostics`), from the interview's
 * own declarations where it has one. An execution declares its own kinds' payloads
 * (`worker/providers/openaiRealtime/diagnostics.ts`, `worker/providers/cascade/diagnostics.ts`),
 * and so does the voice Gate (`worker/shared/contracts/gateTestOptions.ts`); the catalog takes
 * their types alone, so a Runtime build holds no code of an execution it does not offer, nor a
 * local build's options (`scripts/check-runtime-bundle.ts`). A compile-time proof keeps the list
 * and the payloads naming the same kinds.
 *
 * Every kind is at version 2: the log of #1271 wrote each record at version 1, whatever its kind,
 * so a reader tells the two apart while both are kept. A kind whose payload changes takes the
 * next version.
 *
 * The readers' guide (`docs/operations/run-diagnostics.md`) lists every kind with its fields,
 * generated from this catalog (`scripts/run-diagnostics-guide.ts`).
 *
 * Piece: host
 * Implements: D15
 * I/O: none; the declarations of what the diagnostic log writes (`diagnosticLog.ts`).
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */
import { Schema } from "effect";
import type { cascadeDiagnostics } from "../../providers/cascade/diagnostics.ts";
import type { executionDiagnostics as realtimeDiagnostics } from "../../providers/openaiRealtime/diagnostics.ts";
import {
  closingAssessmentType,
  conversationPositionSchema,
  goodbyeInterviewDiagnostics,
  questionsInterviewDiagnostics,
} from "../../shared/contracts/conversationRecords.ts";
import type { gateTestOptionsDiagnostics } from "../../shared/contracts/gateTestOptions.ts";
import { startupObservationSchema } from "../../shared/contracts/startupDiagnostics.ts";

/** One declared kind: its version, and what one record of it says. */
export type DiagnosticDeclaration = Readonly<{ version: number; about: string }>;

/** A kind at the catalog's first version. */
function declared(about: string): DiagnosticDeclaration {
  return { version: 2, about };
}

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const time = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const identity = Schema.Struct({ id: Schema.String, version: Schema.Int });
const optionalText = Schema.optional(Schema.String);

/** Where a failure came from, as `runtime.live_degraded` names it. */
const degradationSource = Schema.Literals(["runtime_controller", "provider", "realtime_execution"]);

/** One message of OpenAI's whose fragments arrived but which never closed. */
const unclosedFragments = Schema.Struct({
  providerEventType: Schema.String,
  itemId: optionalText,
  responseId: optionalText,
  firstFragmentAt: time,
  fragmentCount: Schema.Int.check(Schema.isGreaterThan(0)),
});

/** The fragments of one OpenAI message the Run never saw close, as the Realtime host keeps them. */
export type UnclosedFragments = typeof unclosedFragments.Type;

/** What one pass filed in the Record, by kind, with the id it names when it names one. */
const filed = Schema.Struct({
  kind: Schema.Literals([
    "participant_commit",
    "participant_text",
    "interviewer_words",
    "interviewer_text",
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

const conversationTransition = Schema.Union([
  questionsInterviewDiagnostics["conversation.transition"],
  goodbyeInterviewDiagnostics["conversation.transition"],
]);

/** Where the interview stood, or moved to, as a tool call's record names it. */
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

/** The payload schemas of the kinds the host records itself, the interview's included. */
export const hostDiagnostics = {
  "interview.started": Schema.Struct({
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
  "interview.restarted": Schema.Struct({
    phase: Schema.String,
    workerVersion: Schema.NullOr(Schema.String),
  }),
  "interview.stored_state_undecodable": Schema.Struct({
    kind: Schema.String,
    version: Schema.String,
    reason: Schema.String,
  }),
  "interview.task_failed": Schema.Struct({
    taskId: Schema.String,
    taskKind: Schema.String,
    reason: Schema.Literals(["unknown_kind", "failed", "timed_out"]),
  }),
  "interview.write_failed": Schema.Struct({ message: Schema.String }),
  "interview.participant_speech_ignored": Schema.Struct({
    commitId: Schema.String,
    step: Schema.String,
  }),
  "interview.pass": Schema.Struct({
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
  "interview.run_summary": Schema.Struct({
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
  [closingAssessmentType]: goodbyeInterviewDiagnostics[closingAssessmentType],
};

/**
 * Every kind's payload schema: the host's, and by type alone each execution's and the voice
 * Gate's, which only a local build applies.
 */
type DiagnosticSchemas = typeof hostDiagnostics &
  typeof gateTestOptionsDiagnostics &
  Omit<typeof realtimeDiagnostics, "gate.test_options"> &
  Omit<typeof cascadeDiagnostics, "gate.test_options">;

/** Every kind a Run's diagnostic log holds. */
export const diagnosticCatalog = {
  "interview.started": declared(
    "The Run was created: what it runs, the settings its Start asked for, its time limits, the Runtime's version and a fingerprint of the opening instructions. It opens the Run's log.",
  ),
  "interview.restarted": declared(
    "The Durable Object woke with the Run in storage and its memory gone: the phase it found, and the Runtime's version now.",
  ),
  "interview.stored_state_undecodable": declared(
    "The Run's stored state no longer decodes, so the Run ends as runtime_failed: the shape, its version and why.",
  ),
  "interview.task_failed": declared("A task the Design started delivered no result."),
  "interview.write_failed": declared(
    "A pass's state write threw: nothing of that pass went out, and the Run ends from its last stored state.",
  ),
  "interview.participant_speech_ignored": declared(
    "The participant spoke over the interviewer in a Run that does not allow interruption: the commit ignored, and the step.",
  ),
  "interview.pass": declared(
    "One pass of the Run: the event it handled, and for an OpenAI message its event_id; the stages it visited; whether it wrote and how many bytes; the commands it sent; what it filed in the Record; and the phase after it. A pass that only took in a fragment of an OpenAI message, and did nothing else, has none.",
  ),
  "interview.run_summary": declared(
    "The Run's result froze: its passes, driver messages, saves, alarm requests and procedure gaps (D13), what its diagnostic log wrote by then, and the fragments of OpenAI messages that never closed.",
  ),
  "runtime.startup": declared("A startup stage the Runtime reached, or failed at."),
  "runtime.start_failed": declared(
    "A Start's /connection answer was a refusal or a defect: its code and status, the acceptance answered, and the first startup stage not reached.",
  ),
  "runtime.live_degraded": declared("A failure the live Run heard, once per kind."),
  "runtime.publication_blocked": declared("The application refused the Run's result for good."),
  "runtime.publication_expired": declared(
    "The Run's result could not be delivered before its delivery limit.",
  ),
  "runtime.tool_call_handled": declared(
    "A tool call the model made, and what the Run did with it.",
  ),
  "gate.test_options": declared(
    "The voice Gate's test options the Run applies; only a local build has them.",
  ),
  "conversation.transition": declared(
    "The interview moved: to another question, into its closing, or to its end.",
  ),
  [closingAssessmentType]: declared(
    "Goodbye's and Questions' assessment of their closing, once the result froze.",
  ),
  "realtime.provider_event_observed": declared(
    "One of OpenAI's server events, without its content. Word-by-word fragments have none: the event that closes their message carries the first one's time and their count.",
  ),
  "realtime.reply_supplied": declared(
    "The Gate's supplied reply answered the first participant turn in place of the model's.",
  ),
  "realtime.close_finished": declared("The OpenAI call's hang-up answered."),
  "cascade.media_attached": declared("The browser's media attached to the Cascade session."),
  "cascade.media_detached": declared("The browser's media detached, and why."),
  "cascade.output_started": declared(
    "An interviewer output opened to the browser, and what it says.",
  ),
  "cascade.output_synthesized": declared("Speech output finished synthesizing an output."),
  "cascade.output_delivered": declared(
    "The media session delivered an output's end after its last chunk.",
  ),
  "cascade.output_cancelled": declared("An output was cancelled."),
  "cascade.output_cut": declared("A conversing phase cut the output that moved to it."),
  "cascade.output_failed": declared("An output failed with a provider or media failure."),
  "cascade.listening_opened": declared("A listening opportunity opened."),
  "cascade.listening_closed": declared(
    "A listening opportunity closed, with the chunks it forwarded and discarded.",
  ),
  "cascade.turn_ignored": declared("Speech input ended a turn without recognized text."),
  "cascade.turn_admitted": declared(
    "One participant turn was admitted; its text is in the transcript, not here.",
  ),
  "cascade.input_settled": declared(
    "Input closed while an opportunity was open, and speech input settled what it heard.",
  ),
  "cascade.model_output_item": declared(
    "One output item the model completed in an output's response.",
  ),
  "cascade.model_retry": declared(
    "The model's provider refused an attempt before any of it streamed, and is asked again.",
  ),
  "cascade.model_usage": declared("The model's account of one output's response."),
  "cascade.speech_output_usage": declared(
    "The text one output gave speech synthesis, and the audio delivered for it.",
  ),
  "cascade.speech_input_usage": declared(
    "The participant audio one opportunity forwarded to speech input.",
  ),
  "cascade.session_lost": declared(
    "This Runtime instance no longer holds the Run's Cascade session, as after a restart.",
  ),
  "cascade.input_failed": declared("Speech input failed."),
} satisfies Readonly<Record<string, DiagnosticDeclaration>>;

/** A kind the catalog declares. */
export type DiagnosticKind = keyof typeof diagnosticCatalog;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compile-time proof that the catalog lists exactly the kinds whose payloads are declared. */
export const catalogListsEveryPayload = true satisfies Same<
  DiagnosticKind,
  keyof DiagnosticSchemas
>;

/** The payload a record of `Kind` carries, as its schema accepts it. */
export type DiagnosticPayload<Kind extends DiagnosticKind> = DiagnosticSchemas[Kind]["Type"];

/** The version of `kind` the log writes. */
export function versionOf(kind: DiagnosticKind): number {
  return diagnosticCatalog[kind].version;
}
