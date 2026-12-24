/**
 * Where a deployed Runtime's diagnostic records go, one entry each (`RunDiagnosticLog.workersLogs`
 * in `diagnosticLog.ts`): the console, whose lines Cloudflare's Workers Logs keeps, reading each JSON
 * line's fields so that an operator can filter on them. The log takes its sink as a seam, so a test
 * gives its own and reads the entries back.
 *
 * Piece: host
 * Implements: none
 * I/O: the console.
 */

/** One entry, written as one JSON line. */
type TelemetryEntry = Readonly<Record<string, unknown>>;

/** Where telemetry entries go: `log` for what a Run did, `error` for what an operator looks at. */
export type TelemetryLogSink = Readonly<{
  log(entry: TelemetryEntry): void;
  error(entry: TelemetryEntry): void;
}>;

/** The console: one JSON line per entry, on its output or its error stream. */
export const consoleTelemetrySink: TelemetryLogSink = {
  log: (entry) => console.log(JSON.stringify(entry)),
  error: (entry) => console.error(JSON.stringify(entry)),
};
