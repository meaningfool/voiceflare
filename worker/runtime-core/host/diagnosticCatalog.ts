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
 * since it carries the transcript fragments it closes (#221).
 *
 * Piece: host
 * Implements: none
 * I/O: none; the declarations of what the diagnostic log takes (`diagnosticLog.ts`).
 */
import type { Schema } from "effect";
import { closingAssessmentType } from "../../shared/contracts/conversationRecords.ts";
import type { gateTestOptionsDiagnostics } from "../../shared/contracts/gateTestOptions.ts";
import type { hostDiagnostics } from "./hostDiagnostics.ts";

/**
 * Where a kind's records go: an `operational` one to a deployed Runtime's Workers Logs, and a
 * `trace` one only to a log that keeps everything, as the local Runtime's does.
 */
export type DiagnosticVisibility = "operational" | "trace";

/** How loud a record is: an `error` goes to the error stream, for an operator to look at. */
export type DiagnosticSeverity = "info" | "error";

/**
 * One declared kind, whose records carry `Payload`: its version, what one record of it says, where
 * its records go, and how loud they are, the same for each or as its payload tells.
 */
type DiagnosticDeclaration<Payload> = Readonly<{
  version: number;
  about: string;
  visibility: DiagnosticVisibility;
  severity: DiagnosticSeverity | ((payload: Payload) => DiagnosticSeverity);
}>;

/**
 * Every kind's payload schema the host records, by type alone: the host's and the voice Gate's,
 * which only a local build applies.
 */
type DiagnosticSchemas = typeof hostDiagnostics & typeof gateTestOptionsDiagnostics;

/** A kind the catalog declares: each one whose payload is, which its type holds it to list. */
export type DiagnosticKind = keyof DiagnosticSchemas;

/** The payload a record of `Kind` carries, as its schema accepts it. */
export type DiagnosticPayload<Kind extends DiagnosticKind> = DiagnosticSchemas[Kind]["Type"];

/** Every kind a Run's diagnostic log takes from the host. */
const diagnosticCatalog: {
  readonly [Kind in DiagnosticKind]: DiagnosticDeclaration<DiagnosticPayload<Kind>>;
} = {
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
    version: 2,
    about:
      "The Run's stored state no longer decodes, so the Run ends as runtime_failed: the shape, its version and why.",
    visibility: "operational",
    severity: "error",
  },
  "run.write_failed": {
    version: 2,
    about:
      "A pass's state write threw: nothing of that pass went out, and the Run ends from its last stored state.",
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
    version: 2,
    about:
      "A Start's /connection answer was a refusal or a defect: its code and status, the acceptance answered, and the first startup stage not reached. A refusal is an answer like another; a defect is an error.",
    visibility: "operational",
    severity: ({ failure }) => (failure === "defect" ? "error" : "info"),
  },
  "runtime.live_degraded": {
    version: 2,
    about: "A failure the live Run heard, once per kind.",
    visibility: "operational",
    severity: "error",
  },
  "runtime.publication_blocked": {
    version: 2,
    about: "The application refused the Run's result for good.",
    visibility: "operational",
    severity: "error",
  },
  "runtime.publication_expired": {
    version: 2,
    about: "The Run's result could not be delivered before its delivery limit.",
    visibility: "operational",
    severity: "error",
  },
  "runtime.tool_call_handled": {
    version: 2,
    about: "A tool call the model made, and what the Run did with it.",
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

/** One kind an execution declares, with its payload's schema. */
type ExecutionDiagnostic<Payload extends Schema.Top> = DiagnosticDeclaration<Payload["Type"]> &
  Readonly<{ payload: Payload }>;

/**
 * An execution's own kinds, by name, which its part of the host records beside the host's
 * (`declaration.ts`). Its kinds are its own: they name none the catalog declares.
 */
export type ExecutionDiagnostics = Readonly<
  Record<string, DiagnosticDeclaration<never> & Readonly<{ payload: Schema.Top }>>
>;

/** An execution's kind, declared as the host's are, with the schema its records' payload takes. */
export function executionDiagnostic<Payload extends Schema.Top>(
  declaration: ExecutionDiagnostic<Payload>,
): ExecutionDiagnostic<Payload> {
  return declaration;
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

const catalog: ReadonlyMap<string, DiagnosticDeclaration<never>> = new Map(
  Object.entries(diagnosticCatalog),
);

/**
 * What `kind`'s declaration says of a record carrying `payload`: the catalog's, else the
 * execution's own (`own`). The compiler admits only a declared kind with its own payload; any other
 * kind is a defect.
 */
export function declaredRecord<Own extends ExecutionDiagnostics, Kind extends RecordedKind<Own>>(
  kind: Kind,
  payload: RecordedPayload<Own, Kind>,
  own: Own,
): DeclaredRecord {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: `kind` names the declaration `payload` was typed for; TypeScript does not correlate the two through the lookup.
  const declaration = (catalog.get(kind) ?? own[kind]) as
    | DiagnosticDeclaration<RecordedPayload<Own, Kind>>
    | undefined;

  if (declaration === undefined) throw new Error(`undeclared diagnostic kind ${kind}`);
  const { version, visibility, severity } = declaration;

  return {
    version,
    visibility,
    severity: typeof severity === "function" ? severity(payload) : severity,
  };
}
