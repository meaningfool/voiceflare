import type { LabRuntimeBinding } from "../shared/contracts/runtime.ts";
import type { SqlClient } from "effect/sql";

export type LabFetchBinding = Readonly<{
  fetch(request: Request): Response | Promise<Response>;
}>;

/** Each Lab Run's startup deadline, in its own object (worker/lab/labStartupDeadline.ts). */
export type LabStartupDeadlines = Readonly<{
  /** Arms the Run's deadline at its absolute expiry; another expiry for the same Run refuses. */
  arm(runId: string, expiresAt: number): Promise<void>;
  /** Settles the Run's start now, as far as it can. */
  wake(runId: string): Promise<void>;
}>;

/**
 * What Lab's Worker gives its routes (worker/lab.ts): its database through Effect SQL, Runtime's
 * binding, which Lab calls over RPC, its Runs' startup deadlines, its page's built files, and the
 * origin its CORS answers allow. Each is missing where a test gives none.
 */
export type LabEnvironmentCapabilities = Readonly<{
  LAB_DB?: SqlClient.SqlClient | undefined;
  RUNTIME_WORKER?: LabRuntimeBinding | undefined;
  LAB_STARTUP_DEADLINE?: LabStartupDeadlines | undefined;
  ASSETS?: LabFetchBinding | undefined;
  ALLOWED_ORIGIN?: string;
}>;
