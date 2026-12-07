import { redactSecrets } from "../http.ts";

/**
 * The diagnostics environment name Lab gives the Runtime's Start. Applications record no
 * diagnostics since #1274: each Run's log is the Runtime's
 * (`worker/runtime-core/host/diagnosticLog.ts`).
 */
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
