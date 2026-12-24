/**
 * The diagnostic catalog: every kind of record a Run's diagnostic log holds, declared once, with
 * its payload's schema and its version. The log is
 * closed: recording a kind this catalog does not declare, or a payload its schema does not
 * accept, fails type-checking (`DiagnosticPayload`). A payload holds no participant's words and
 * no prompt text.
 *
 * The catalog lists every kind the host records with its version and what one record says. The
 * host declares the payload schemas of the kinds it records itself (`hostDiagnostics.ts`), from
 * the design's own declarations where it has one, and so does the voice Gate
 * (`worker/shared/contracts/gateTestOptions.ts`), whose schemas the catalog takes by type alone, so
 * a Runtime build holds no code of a local build's options. A compile-time proof keeps the list
 * and the payloads naming the same kinds.
 *
 * An execution declares its own kinds, each with its version, what one record says and its
 * payload's schema (`ExecutionDiagnostics`), beside its part of the host, as Realtime's does
 * (`executions/realtime.ts`). Its part records those and the host's kinds, and no other
 * execution's: the catalog imports no execution, so a Runtime build holds no code of an execution
 * it does not offer.
 *
 * Every kind starts at version 2: the log of #1271 wrote each record at version 1, whatever its
 * kind, so a reader tells the two apart while both are kept. A kind whose payload changes takes
 * the next version: `run.started` was at version 3 once its Start's reasoning effort moved into
 * the execution's settings and its language and settings became required (#108), and is at
 * version 4 since its limits name the silence limit the Start set (#174). Realtime's
 * `realtime.provider_event_observed` is at version 3 since an error's free-text `message` left its
 * payload (#196).
 *
 * Piece: host
 * Implements: none
 * I/O: none; the declarations of what the diagnostic log writes (`diagnosticLog.ts`).
 */
import type { Schema } from "effect";
import { closingAssessmentType } from "../../shared/contracts/conversationRecords.ts";
import type { gateTestOptionsDiagnostics } from "../../shared/contracts/gateTestOptions.ts";
import type { hostDiagnostics } from "./hostDiagnostics.ts";

/** One declared kind: its version, and what one record of it says. */
type DiagnosticDeclaration = Readonly<{ version: number; about: string }>;

/** A kind at the catalog's first version, or at the later one its payload moved to. */
function declared(about: string, version = 2): DiagnosticDeclaration {
  return { version, about };
}

/**
 * Every kind's payload schema the host records, by type alone: the host's and the voice Gate's,
 * which only a local build applies.
 */
type DiagnosticSchemas = typeof hostDiagnostics & typeof gateTestOptionsDiagnostics;

/** Every kind a Run's diagnostic log holds. */
const diagnosticCatalog = {
  "run.started": declared(
    "The Run was created: what it runs, the interruption, language and execution settings its Start asked for, its time limits, the silence limit its Start set, the Runtime's version and a fingerprint of the opening instructions. It opens the Run's log.",
    4,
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
    "The participant spoke over the agent in a Run that does not allow interruption: the commit ignored, and the step.",
  ),
  "run.pass": declared(
    "One pass of the Run: the event it handled, and for an OpenAI message its event_id; the stages it visited; whether it wrote and how many bytes; the commands it sent; what it filed in the Record; and the phase after it. A pass that only took in a fragment of an OpenAI message, and did nothing else, has none.",
  ),
  "run.summary": declared(
    "The Run's result froze: its passes, driver messages, saves, alarm requests and procedure gaps, what its diagnostic log wrote by then, and the fragments of OpenAI messages that never closed.",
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
  "conversation.decision": declared(
    "A turn decision the conversation's design made: the step active then, the turn's number on it, whether a deterministic rule or an observation decided, the observed values with the probability of true when given, and the outcome. It holds no participant's words and no prompt text.",
  ),
  [closingAssessmentType]: declared(
    "The conversation's assessment of its closing, once the result froze.",
  ),
} satisfies Readonly<Record<string, DiagnosticDeclaration>>;

/** A kind the catalog declares. */
export type DiagnosticKind = keyof typeof diagnosticCatalog;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compile-time proof that the catalog lists exactly the kinds whose payloads are declared. */
void (true satisfies Same<DiagnosticKind, keyof DiagnosticSchemas>);

/** The payload a record of `Kind` carries, as its schema accepts it. */
export type DiagnosticPayload<Kind extends DiagnosticKind> = DiagnosticSchemas[Kind]["Type"];

/** One kind an execution declares: its version, what one record says, and its payload's schema. */
type ExecutionDiagnostic = DiagnosticDeclaration & Readonly<{ payload: Schema.Top }>;

/**
 * An execution's own kinds, by name, which its part of the host records beside the host's
 * (`declaration.ts`). Its kinds are its own: they name none the catalog declares.
 */
export type ExecutionDiagnostics = Readonly<Record<string, ExecutionDiagnostic>>;

/**
 * An execution's kind with its payload's schema, at the catalog's first version or at the later one
 * its payload moved to.
 */
export function executionDiagnostic<Payload extends Schema.Top>(
  about: string,
  payload: Payload,
  version = 2,
): DiagnosticDeclaration & Readonly<{ payload: Payload }> {
  return { ...declared(about, version), payload };
}

/** A kind an execution's part records: one the catalog declares, or one of its own. */
export type RecordedKind<Own extends ExecutionDiagnostics> = DiagnosticKind | (keyof Own & string);

/** The payload a record of `Kind` carries, as the catalog or the execution's own schema accepts it. */
export type RecordedPayload<
  Own extends ExecutionDiagnostics,
  Kind extends RecordedKind<Own>,
> = Kind extends DiagnosticKind
  ? DiagnosticPayload<Kind>
  : Kind extends keyof Own
    ? Own[Kind]["payload"]["Type"]
    : never;

const catalogVersions: ReadonlyMap<string, number> = new Map(
  Object.entries(diagnosticCatalog).map(([kind, { version }]) => [kind, version]),
);

/**
 * The version of `kind` the log writes: the catalog's, else the execution's own declaration's
 * (`own`). The compiler admits only a declared kind; any other is a defect.
 */
export function versionOf(kind: string, own: ExecutionDiagnostics = {}): number {
  const version = catalogVersions.get(kind) ?? own[kind]?.version;

  if (version === undefined) throw new Error(`undeclared diagnostic kind ${kind}`);

  return version;
}
