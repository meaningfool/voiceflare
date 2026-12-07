/**
 * Test support: a page of a Run's diagnostic log as the readers of the local Runtime's
 * `/diagnostics` route decode it at their ingress (`diagnosticPage.ts`), the voice suite's
 * included (`tests/voice/lab.ts`).
 *
 * Piece: host (test support)
 * Implements: none
 */
import { Schema } from "effect";
import { diagnosticPageRows, type DiagnosticPage } from "./diagnosticPage.ts";

const diagnosticRowSchema = Schema.Struct({
  seq: Schema.Int.check(Schema.isGreaterThan(0)),
  at: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  kind: Schema.NonEmptyString,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  payload: Schema.String,
});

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

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compile-time proof that the readers decode exactly the page the route answers. */
void (true satisfies Same<typeof diagnosticPageSchema.Type, DiagnosticPage>);
