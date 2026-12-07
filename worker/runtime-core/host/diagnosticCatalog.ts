/**
 * The diagnostic catalog: every kind of record a Run's diagnostic log holds, declared once, with
 * its payload's schema and its version. The log is
 * closed: recording a kind this catalog does not declare, or a payload its schema does not
 * accept, fails type-checking (`DiagnosticPayload`). A payload holds no participant's words and
 * no prompt text.
 *
 * The catalog lists every kind with its version and what one record says. The host declares the
 * payload schemas of the kinds it records itself (`hostDiagnostics.ts`), from the design's own
 * declarations where it has one; an execution declares its own kinds' payloads
 * (`worker/providers/openaiRealtime/diagnostics.ts`), and so does the voice Gate
 * (`worker/shared/contracts/gateTestOptions.ts`). The catalog takes their types alone, so a
 * Runtime build holds no code of an execution it does not offer, nor a local build's options. A
 * compile-time proof keeps the list and the payloads naming the same kinds.
 *
 * Every kind is at version 2: the log of #1271 wrote each record at version 1, whatever its kind,
 * so a reader tells the two apart while both are kept. A kind whose payload changes takes the
 * next version.
 *
 * Piece: host
 * Implements: D15
 * I/O: none; the declarations of what the diagnostic log writes (`diagnosticLog.ts`).
 */
import type { executionDiagnostics as realtimeDiagnostics } from "../../providers/openaiRealtime/diagnostics.ts";
import { closingAssessmentType } from "../../shared/contracts/conversationRecords.ts";
import type { gateTestOptionsDiagnostics } from "../../shared/contracts/gateTestOptions.ts";
import type { hostDiagnostics } from "./hostDiagnostics.ts";

/** One declared kind: its version, and what one record of it says. */
type DiagnosticDeclaration = Readonly<{ version: number; about: string }>;

/** A kind at the catalog's first version. */
function declared(about: string): DiagnosticDeclaration {
  return { version: 2, about };
}

/**
 * Every kind's payload schema, by type alone: the host's, each execution's and the voice Gate's,
 * which only a local build applies.
 */
type DiagnosticSchemas = typeof hostDiagnostics &
  typeof gateTestOptionsDiagnostics &
  Omit<typeof realtimeDiagnostics, "gate.test_options">;

/** Every kind a Run's diagnostic log holds. */
const diagnosticCatalog = {
  "run.started": declared(
    "The Run was created: what it runs, the settings its Start asked for, its time limits, the Runtime's version and a fingerprint of the opening instructions. It opens the Run's log.",
  ),
  "run.restarted": declared(
    "The Durable Object woke with the Run in storage and its memory gone: the phase it found, and the Runtime's version now.",
  ),
  "run.stored_state_undecodable": declared(
    "The Run's stored state no longer decodes, so the Run ends as runtime_failed: the shape, its version and why.",
  ),
  "run.write_failed": declared(
    "A pass's state write threw: nothing of that pass went out, and the Run ends from its last stored state.",
  ),
  "run.participant_speech_ignored": declared(
    "The participant spoke over the interviewer in a Run that does not allow interruption: the commit ignored, and the step.",
  ),
  "run.pass": declared(
    "One pass of the Run: the event it handled, and for an OpenAI message its event_id; the stages it visited; whether it wrote and how many bytes; the commands it sent; what it filed in the Record; and the phase after it. A pass that only took in a fragment of an OpenAI message, and did nothing else, has none.",
  ),
  "run.summary": declared(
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
  "conversation.transition": declared("The conversation moved into its closing, or to its end."),
  [closingAssessmentType]: declared(
    "The conversation's assessment of its closing, once the result froze.",
  ),
  "realtime.provider_event_observed": declared(
    "One of OpenAI's server events, without its content. Word-by-word fragments have none: the event that closes their message carries the first one's time and their count.",
  ),
  "realtime.close_finished": declared("The OpenAI call's hang-up answered."),
} satisfies Readonly<Record<string, DiagnosticDeclaration>>;

/** A kind the catalog declares. */
export type DiagnosticKind = keyof typeof diagnosticCatalog;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compile-time proof that the catalog lists exactly the kinds whose payloads are declared. */
void (true satisfies Same<DiagnosticKind, keyof DiagnosticSchemas>);

/** The payload a record of `Kind` carries, as its schema accepts it. */
export type DiagnosticPayload<Kind extends DiagnosticKind> = DiagnosticSchemas[Kind]["Type"];

/** The version of `kind` the log writes. */
export function versionOf(kind: DiagnosticKind): number {
  return diagnosticCatalog[kind].version;
}
