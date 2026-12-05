import { redactSecrets } from "../http.ts";

/**
 * The D1 capabilities the test databases implement (worker/shared/testing/d1.ts), which test
 * support writes through, and the diagnostics environment name Lab gives the Runtime's
 * Start. The Workers themselves read their databases through Effect SQL. Applications record no
 * diagnostics since #1274: each Run's log is the Runtime's
 * (`worker/runtime-core/host/diagnosticLog.ts`).
 */
export type D1RunResultCapability = Readonly<{
  success?: boolean;
  meta?: Readonly<Record<string, unknown>>;
}>;

export type D1RowsResultCapability = Readonly<{
  results: readonly Readonly<Record<string, unknown>>[];
  success?: boolean;
  meta?: Readonly<Record<string, unknown>>;
}>;

export interface D1PreparedStatementCapability {
  bind(...values: unknown[]): D1PreparedStatementCapability;
  run(): Promise<D1RunResultCapability>;
  all(): Promise<D1RowsResultCapability>;
  first(): Promise<Readonly<Record<string, unknown>> | null>;
}

export interface D1DatabaseCapability {
  prepare(query: string): D1PreparedStatementCapability;
}

const defaultEnvironment = "local";
const maxDiagnosticStringLength = 500;

/** The Worker's `ENVIRONMENT` setting, as a Start's diagnostics context names it. */
export function readDiagnosticsEnvironment<Environment extends object = object>(
  env?: Environment,
): string {
  const environment = env !== undefined && "ENVIRONMENT" in env ? env.ENVIRONMENT : undefined;

  return normalizeDiagnosticString(environment, defaultEnvironment);
}

function normalizeDiagnosticString<Value>(value: Value, fallback = ""): string {
  if (typeof value !== "string") {
    return fallback;
  }

  const normalized = redactSecrets(value).trim().replace(/\s+/g, " ");

  if (normalized.length === 0) {
    return fallback;
  }

  return normalized.length > maxDiagnosticStringLength
    ? `${normalized.slice(0, maxDiagnosticStringLength - 3)}...`
    : normalized;
}
