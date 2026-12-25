/**
 * The diagnostic catalog: every kind of record a Run's diagnostic log takes, declared once, with
 * its payload's schema, its version, where its records go and how loud they are. The log is
 * closed: recording a kind this catalog does not declare, or a payload its schema does not
 * accept, fails type-checking (`DiagnosticPayload`). A payload holds no participant's words and
 * no prompt text.
 *
 * The catalog lists every kind the host records with its version and what one record says. The
 * host declares the payload schemas of the kinds it records itself (`hostDiagnostics.ts`), from
 * the design's own declarations where it has one, and so does the voice Gate
 * (`worker/shared/contracts/gateTestOptions.ts`), whose schemas the catalog takes by type alone, so
 * a Runtime build holds no code of a local build's options. The catalog's type keeps the list and
 * the payloads naming the same kinds.
 *
 * An execution declares its own kinds, each with its version, what one record says and its
 * payload's schema (`ExecutionDiagnostics`), beside its part of the host, as Realtime's does
 * (`executions/realtime.ts`). Its part records those and the host's kinds, and no other
 * execution's: the catalog imports no execution, so a Runtime build holds no code of an execution
 * it does not offer.
 *
 * No list names the kinds production emits: each declaration, the host's and an execution's alike,
 * says whether its records are for it (`DiagnosticDeclaration`), so a new execution's are classified
 * where they are declared. A kind is `operational` when it tracks the
 * Run's own boundaries, a provider's session opening or lost, a retry, a tool call, the
 * conversation's moves and decisions, the delivery's outcome or the Run's summary; it is `trace`
 * when it tracks a pass's mechanics, a provider's raw frames or a turn's routine media.
 *
 * Every kind starts at version 2: the log of #1271 wrote each record at version 1, whatever its
 * kind, so a reader tells the two apart while both are kept. A kind whose payload changes takes
 * the next version: `run.started` was at version 3 once its Start's reasoning effort moved into
 * the execution's settings and its language and settings became required (#108), and is at
 * version 4 since its limits name the silence limit the Start set (#174). `run.summary` is at
 * version 3 since it counts the rows its saves wrote and what became of its records, whatever log
 * keeps them (#221). Realtime's `realtime.provider_event_observed` is at version 3 since an error's
 * free-text `message` left its payload (#196), and Gemini Live's `gemini_live.provider_message`
 * since it carries the transcript fragments it closes (#221). Six kinds are at version 3 since no
 * text Runtime did not write reaches their payloads (#230): `runtime.start_failed`,
 * `run.write_failed`, `runtime.publication_blocked` and `runtime.publication_expired` carry codes of
 * Runtime's own in place of an exception's or an application's words, `runtime.tool_call_handled`
 * names only a tool the Run's design declared, and `run.stored_state_undecodable` names only a
 * version that is a whole number, and whether the Run had settled.
 *
 * Piece: host
 * Implements: none
 * I/O: none; the declarations of what the diagnostic log takes (`diagnosticLog.ts`).
 */
import { Option, Schema } from "effect";
import { closingAssessmentType } from "../../shared/contracts/conversationRecords.ts";
import type { gateTestOptionsDiagnostics } from "../../shared/contracts/gateTestOptions.ts";
import { hostDiagnostics } from "./hostDiagnostics.ts";

/**
 * Where a kind's records go: an `operational` one to a deployed Runtime's Workers Logs, and a
 * `trace` one only to a log that keeps everything, as the local Runtime's does.
 */
export type DiagnosticVisibility = "operational" | "trace";

/** How loud a record is: an `error` goes to the error stream, for an operator to look at. */
export type DiagnosticSeverity = "info" | "error";

/**
 * One declared kind, whose records carry `Payload`, as its declaration is written: its version, what
 * one record of it says, where its records go, and how loud they are, the same for each or as its
 * payload tells.
 */
type DiagnosticDeclaration<Payload> = Readonly<{
  version: number;
  about: string;
  visibility: DiagnosticVisibility;
  severity: DiagnosticSeverity | ((payload: Payload) => DiagnosticSeverity);
}>;

/** How loud a record is, told from whatever payload it carries (`toldBy`). */
type ToldSeverity = (payload: unknown) => DiagnosticSeverity;

/**
 * One declared kind as a Run's log reads it, whatever its payload: its severity the same for each
 * record, or told from the record's payload by the kind's own schema.
 */
type DeclaredKind = Readonly<{
  version: number;
  about: string;
  visibility: DiagnosticVisibility;
  severity: DiagnosticSeverity | ToldSeverity;
}>;

/**
 * A severity told from a record's payload as `schema`, its kind's own, reads it: `tell` sees the
 * payload as its kind declares it. A payload the schema does not read, which no record of the kind
 * carries, is told as an error, so that it is seen.
 */
function toldBy<Payload extends Schema.Top>(
  schema: Payload,
  tell: (payload: Payload["Type"]) => DiagnosticSeverity,
): ToldSeverity {
  const typed = Schema.toType(schema);

  return (payload: unknown) =>
    Option.match(Schema.decodeUnknownOption(typed)(payload), {
      onNone: () => "error",
      onSome: tell,
    });
}

/**
 * Every kind's payload schema the host records, by type alone: the host's and the voice Gate's,
 * which only a local build applies.
 */
type DiagnosticSchemas = typeof hostDiagnostics & typeof gateTestOptionsDiagnostics;

/** A kind the catalog declares: each one whose payload is, which its type holds it to list. */
export type DiagnosticKind = keyof DiagnosticSchemas;

/** The payload a record of `Kind` carries, as its schema accepts it. */
export type DiagnosticPayload<Kind extends DiagnosticKind> = DiagnosticSchemas[Kind]["Type"];

/**
 * Every kind a Run's diagnostic log takes from the host. A kind whose severity its payload tells
 * reads it by its own schema (`toldBy`).
 */
const diagnosticCatalog: { readonly [Kind in DiagnosticKind]: DeclaredKind } = {
  "run.started": {
    version: 4,
    about:
      "The Run was created: what it runs, the interruption, language and execution settings its Start asked for, its time limits, the silence limit its Start set, the Runtime's version and a fingerprint of the opening instructions. It opens the Run's log.",
    visibility: "operational",
    severity: "info",
  },
  "run.restarted": {
    version: 2,
    about:
      "The Durable Object woke with the Run in storage and its memory gone: the phase it found, and the Runtime's version now.",
    visibility: "operational",
    severity: "info",
  },
  "run.stored_state_undecodable": {
    version: 3,
    about:
      "The Run's stored state no longer decodes, so the Run ends as runtime_failed: the shape, the version its row claims, why, and whether its delivery had already settled. A settled Run's is a wake with nothing left to tell, not an error.",
    visibility: "operational",
    severity: toldBy(hostDiagnostics["run.stored_state_undecodable"], ({ settled }) =>
      settled ? "info" : "error",
    ),
  },
  "run.write_failed": {
    version: 3,
    about:
      "A pass's state write threw: nothing of that pass went out, and the Run ends from its last stored state. The failure is classified, never the storage's own words.",
    visibility: "operational",
    severity: "error",
  },
  "run.participant_speech_ignored": {
    version: 2,
    about:
      "The participant spoke over the agent in a Run that does not allow interruption: the commit ignored, and the step.",
    visibility: "operational",
    severity: "info",
  },
  "run.pass": {
    version: 2,
    about:
      "One pass of the Run: the event it handled, and for a provider's message the id its provider gives it, if any; the stages it visited; whether it wrote and how many bytes; the commands it sent; what it filed in the Record; and the phase after it. A pass that only took in a fragment of a provider's message, and did nothing else, has none.",
    visibility: "trace",
    severity: "info",
  },
  "run.summary": {
    version: 3,
    about:
      "The Run's result froze: its passes, driver messages, saves, the rows they wrote, alarm requests and procedure gaps, what became of its diagnostic records by then, and the fragments of provider messages that never closed.",
    visibility: "operational",
    severity: "info",
  },
  "runtime.startup": {
    version: 2,
    about: "A startup stage the Runtime reached, or failed at.",
    visibility: "operational",
    severity: "info",
  },
  "runtime.start_failed": {
    version: 3,
    about:
      "A Start's /connection answer was a refusal or a defect: its code and status, the acceptance answered, the first startup stage not reached, and, for an application unavailable for its authorization, why in Runtime's own codes. A client's refusal (4xx) is an answer like another; a defect, or a refusal of the Runtime's own (5xx), is an error.",
    visibility: "operational",
    severity: toldBy(hostDiagnostics["runtime.start_failed"], ({ failure, status }) =>
      failure === "defect" || status >= 500 ? "error" : "info",
    ),
  },
  "runtime.live_degraded": {
    version: 2,
    about: "A failure the live Run heard, once per kind.",
    visibility: "operational",
    severity: "error",
  },
  "runtime.publication_blocked": {
    version: 3,
    about:
      "The application refused the Run's result for good: why, in Runtime's own delivery codes, never the application's words.",
    visibility: "operational",
    severity: "error",
  },
  "runtime.publication_expired": {
    version: 3,
    about:
      "The Run's result could not be delivered before its delivery limit: its last attempt's failure, in Runtime's own delivery codes.",
    visibility: "operational",
    severity: "error",
  },
  "runtime.tool_call_handled": {
    version: 3,
    about:
      "A tool call the model made, and what the Run did with it: the tool's name when the Run's design declared it, else undeclared.",
    visibility: "operational",
    severity: "info",
  },
  "gate.test_options": {
    version: 2,
    about: "The voice Gate's test options the Run applies; only a local build has them.",
    visibility: "trace",
    severity: "info",
  },
  "conversation.transition": {
    version: 2,
    about: "The conversation moved into its closing, or to its end.",
    visibility: "operational",
    severity: "info",
  },
  "conversation.decision": {
    version: 2,
    about:
      "A turn decision the conversation's design made: the step active then, the turn's number on it, whether a deterministic rule or an observation decided, the observed values with the probability of true when given, and the outcome. It holds no participant's words and no prompt text.",
    visibility: "operational",
    severity: "info",
  },
  [closingAssessmentType]: {
    version: 2,
    about: "The conversation's assessment of its closing, once the result froze.",
    visibility: "operational",
    severity: "info",
  },
};

/** One kind an execution declares, as a Run's log reads it, with its payload's schema. */
type ExecutionDiagnostic<Payload extends Schema.Top> = DeclaredKind &
  Readonly<{ payload: Payload }>;

/**
 * An execution's own kinds, by name, which its part of the host records beside the host's
 * (`declaration.ts`). Its kinds are its own: they name none the catalog declares.
 */
export type ExecutionDiagnostics = Readonly<Record<string, ExecutionDiagnostic<Schema.Top>>>;

/**
 * An execution's kind, declared as the host's are, with the schema its records' payload takes: a
 * severity it tells from its payload sees the payload as that schema reads it (`toldBy`).
 */
export function executionDiagnostic<Payload extends Schema.Top>(
  declaration: DiagnosticDeclaration<Payload["Type"]> & Readonly<{ payload: Payload }>,
): ExecutionDiagnostic<Payload> {
  const { severity, payload } = declaration;

  return {
    ...declaration,
    severity: typeof severity === "function" ? toldBy(payload, severity) : severity,
  };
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

/** What a record takes from its kind's declaration. */
type DeclaredRecord = Readonly<{
  version: number;
  visibility: DiagnosticVisibility;
  severity: DiagnosticSeverity;
}>;

const catalog: ReadonlyMap<string, DeclaredKind> = new Map(Object.entries(diagnosticCatalog));

/**
 * What `kind`'s declaration says of a record carrying `payload`: the catalog's, else the
 * execution's own (`own`). The compiler admits only a declared kind with its own payload; any other
 * kind is a defect. Each declaration tells its severity from any payload, by its kind's own schema
 * (`toldBy`), so the lookup needs to know nothing of the payload's type.
 */
export function declaredRecord<Own extends ExecutionDiagnostics, Kind extends RecordedKind<Own>>(
  kind: Kind,
  payload: RecordedPayload<Own, Kind>,
  own: Own,
): DeclaredRecord {
  const declaration: DeclaredKind | undefined = catalog.get(kind) ?? own[kind];

  if (declaration === undefined) throw new Error(`undeclared diagnostic kind ${kind}`);
  const { version, visibility, severity } = declaration;

  return {
    version,
    visibility,
    severity: typeof severity === "function" ? severity(payload) : severity,
  };
}
