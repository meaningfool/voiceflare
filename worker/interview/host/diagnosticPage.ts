/**
 * A page of a Run's diagnostic log, as the local Runtime's `/diagnostics` route answers it
 * (`docs/plans/runtime-diagnostics.md`, slice 4): the rows after the cursor the request names, in
 * the order recorded, each as the log's table holds it (`diagnosticLog.ts`), its payload as JSON
 * text. A page holds at most 1,000 rows; `cursor` is the last row's sequence, or the request's when
 * the page is empty, and `hasMore` says whether rows follow. Production's Runtime has no such
 * route. The voice suite reads its evidence through it (`tests/voice-interview/runtime-records.ts`).
 *
 * Piece: host
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#delivery
 */
import { Schema } from "effect";

/** The most rows one page holds: a Run's log holds at most 10,000, so ten pages. */
export const diagnosticPageRows = 1_000;

const diagnosticRowSchema = Schema.Struct({
  seq: Schema.Int.check(Schema.isGreaterThan(0)),
  at: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  kind: Schema.NonEmptyString,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  payload: Schema.String,
});

/** One row of a Run's log: its sequence, time, kind, version and payload's JSON. */
export type DiagnosticRow = typeof diagnosticRowSchema.Type;

/**
 * A page of a Run's log, which each reader of the route's JSON decodes at its ingress, refusing
 * any field the page or its rows do not declare (`onExcessProperty: "error"`).
 */
export const diagnosticPageSchema = Schema.Struct({
  runId: Schema.NonEmptyString,
  records: Schema.Array(diagnosticRowSchema).check(Schema.isMaxLength(diagnosticPageRows)),
  cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  hasMore: Schema.Boolean,
});

/** A page of a Run's log. */
export type DiagnosticPage = typeof diagnosticPageSchema.Type;
