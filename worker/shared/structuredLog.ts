// Where a Worker writes its structured log lines: one JSON object per line on the error stream,
// which Workers Logs keeps. Production writes them to the console (`consoleLog`); the code that
// logs takes its sink as a seam, so a test gives its own and reads the entries back, with no spy
// on the console.

/** One structured log entry, written as one JSON line. */
type StructuredLogEntry = Readonly<Record<string, unknown>>;

/** Where structured log entries go. */
export type StructuredLogSink = Readonly<{ error(entry: StructuredLogEntry): void }>;

/** The console's error stream, where Workers Logs keeps what a Worker writes: one JSON line each. */
export const consoleLog: StructuredLogSink = {
  error: (entry) => console.error(JSON.stringify(entry)),
};
