/**
 * A page of a Run's diagnostic log, as the local Runtime's `/diagnostics` route answers it: the
 * rows after the cursor the request names, in
 * the order recorded, each as the log's table holds it (`diagnosticLog.ts`), its payload as JSON
 * text. A page holds at most 1,000 rows; `cursor` is the last row's sequence, or the request's when
 * the page is empty, and `hasMore` says whether rows follow. Production's Runtime has no such
 * route. The voice suite reads its evidence through it (`tests/voice/lab.ts`), and decodes it with
 * the readers' schema (`diagnosticPage.testing.ts`), which the compiler holds to these types.
 *
 * Piece: host
 * Implements: none
 */

/** The most rows one page holds: a Run's log holds at most 10,000, so ten pages. */
export const diagnosticPageRows = 1_000;

/** One row of a Run's log: its sequence, time, kind, version and payload's JSON. */
export type DiagnosticRow = Readonly<{
  seq: number;
  at: number;
  kind: string;
  version: number;
  payload: string;
}>;

/** A page of a Run's log. */
export type DiagnosticPage = Readonly<{
  runId: string;
  records: readonly DiagnosticRow[];
  cursor: number;
  hasMore: boolean;
}>;
