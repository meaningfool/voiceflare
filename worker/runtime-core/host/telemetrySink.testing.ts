/**
 * Test support: production's diagnostic log over a sink that keeps what it is given, so a test that
 * hosts production's log reads its lines back, and none reaches the test run's own output.
 *
 * Piece: host (test support)
 * Implements: none
 */
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import type { TelemetryLogSink } from "./telemetrySink.ts";

/** One line the log emitted: the stream it went to, and its entry. */
export type TelemetryLine = Readonly<{
  stream: "log" | "error";
  entry: Parameters<TelemetryLogSink["log"]>[0];
}>;

/** Production's log, and the lines it emitted, in order, each told to `observe` as it goes out. */
export function capturedWorkersLogs(observe: (line: TelemetryLine) => void = () => undefined) {
  const lines: TelemetryLine[] = [];

  const keep = (line: TelemetryLine) => {
    lines.push(line);
    observe(line);
  };

  const layer = RunDiagnosticLog.workersLogs({
    log: (entry) => keep({ stream: "log", entry }),
    error: (entry) => keep({ stream: "error", entry }),
  });

  return { layer, lines };
}
