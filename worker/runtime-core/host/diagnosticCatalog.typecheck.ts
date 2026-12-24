/**
 * Compile-time cases for the diagnostic catalog: the Runtime records only a kind the catalog
 * declares, and only with the payload that kind's schema accepts; and every declaration, the
 * catalog's and an execution's, whose type they share, says where its records go and how loud they
 * are. Typechecking the tests fails if anything else becomes expressible. Each case is labelled with
 * the identifier it proves.
 *
 * Piece: host (type cases)
 * Implements: none
 */
import { Schema } from "effect";
import { executionDiagnostic } from "./diagnosticCatalog.ts";
import type { HostedContext } from "./execution.ts";

declare const context: HostedContext<never>;

// a kind the catalog does not declare cannot be recorded
export const undeclaredKind = () =>
  // @ts-expect-error The catalog no longer declares realtime.reply_cut.
  context.record("realtime.reply_cut", 0, { responseId: "<reply>" });

// a declared kind is recorded only with its own payload
export const foreignPayload = () =>
  // @ts-expect-error run.write_failed carries its message, not a reason.
  context.record("run.write_failed", 0, { reason: "<reason>" });

// a payload never carries envelope fields such as `visitId`
export const envelopeField = () =>
  context.record("runtime.tool_call_handled", 0, {
    toolName: "<tool>",
    toolCallId: null,
    responseId: null,
    argumentsBytes: null,
    state: null,
    outcome: "ignored",
    reason: "not_interpreted",
    // @ts-expect-error A payload declares no envelope field.
    visitId: null,
  });

// the catalog declares no execution's kind: Realtime's are its part's own
export const executionKind = () =>
  // @ts-expect-error A part that declares no kind of its own cannot record Realtime's.
  context.record("realtime.close_finished", 0, {
    source: "realtime_execution",
    provider: "openai_realtime",
    result: "succeeded",
  });

/** The payload of the kinds declared below. */
const payload = Schema.Struct({ code: Schema.String });

// a declaration names its visibility: no default sends a kind's records to production, or keeps them
export const withoutVisibility = () =>
  // @ts-expect-error A declaration names its visibility.
  executionDiagnostic({ version: 2, about: "<about>", severity: "info", payload });

// a declaration names its severity
export const withoutSeverity = () =>
  // @ts-expect-error A declaration names its severity.
  executionDiagnostic({ version: 2, about: "<about>", visibility: "trace", payload });

// a visibility is one of the two the logs know
export const unknownVisibility = () =>
  executionDiagnostic({
    version: 2,
    about: "<about>",
    // @ts-expect-error A kind is operational or trace.
    visibility: "verbose",
    severity: "info",
    payload,
  });

// a severity may be told from the kind's own payload
export const severityOfPayload = () =>
  executionDiagnostic({
    version: 2,
    about: "<about>",
    visibility: "operational",
    severity: ({ code }) => (code === "<lost>" ? "error" : "info"),
    payload,
  });

// and from no other's
export const severityOfForeignPayload = () =>
  executionDiagnostic({
    version: 2,
    about: "<about>",
    visibility: "operational",
    // @ts-expect-error The kind's payload has no failure.
    severity: ({ failure }) => (failure === "defect" ? "error" : "info"),
    payload,
  });
