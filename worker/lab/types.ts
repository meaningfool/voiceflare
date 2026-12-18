import * as Data from "effect/Data";
import type { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { RuntimeBinding } from "../shared/contracts/runtime.ts";
import type { StructuredLogSink } from "../shared/structuredLog.ts";

export type LabFetchBinding = Readonly<{
  fetch(request: Request): Response | Promise<Response>;
}>;

/**
 * A Run's startup-deadline object refused a call, or could not be reached, with the reason Lab
 * logs.
 */
export class LabStartupDeadlineUnavailable extends Data.TaggedError(
  "LabStartupDeadlineUnavailable",
)<{ readonly reason: string }> {}

/**
 * Each Lab Run's startup deadline, in its own object (worker/lab/labStartupDeadline.ts), called
 * from Lab's routes as Effects. A call fails when the object refuses it or cannot be reached.
 */
type LabStartupDeadlines = Readonly<{
  /** Arms the Run's deadline at its absolute expiry; another expiry for the same Run refuses. */
  arm(runId: string, expiresAt: number): Effect.Effect<void, LabStartupDeadlineUnavailable>;
  /** Settles the Run's start now, as far as it can. */
  wake(runId: string): Effect.Effect<void, LabStartupDeadlineUnavailable>;
}>;

/**
 * What Lab's Worker gives its routes (worker/lab.ts): its database through Effect SQL, Runtime's
 * binding, which Lab calls over RPC, its Runs' startup deadlines, its page's built files, its
 * port, when its stage fixes one, and the one extra local origin its developer allows
 * (worker/lab/labAccess.ts). Each is missing where a test gives none. Lab's structured log
 * lines go to `log`, the console's error stream unless a test gives another.
 */
export type LabEnvironmentCapabilities = Readonly<{
  LAB_DB?: SqlClient.SqlClient | undefined;
  RUNTIME_WORKER?: RuntimeBinding | undefined;
  LAB_STARTUP_DEADLINE?: LabStartupDeadlines | undefined;
  ASSETS?: LabFetchBinding | undefined;
  LAB_PORT?: number;
  ALLOWED_ORIGIN?: string;
  log?: StructuredLogSink;
}>;
