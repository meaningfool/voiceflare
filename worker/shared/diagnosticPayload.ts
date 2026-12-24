import { withoutUndefined } from "./http.ts";

/** A diagnostic payload's value once sanitized, however deep. */
export type DiagnosticData =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | CallableFunction
  | null
  | undefined
  | DiagnosticData[]
  | { readonly [key: string]: DiagnosticData };

const maxDiagnosticStringLength = 500;

const sensitiveDiagnosticKeys = new Set([
  "authorization",
  "cookie",
  "headers",
  "instructions",
  "providerpayload",
  "prompt",
  "publiclinktoken",
  "rawprovider",
  "rawproviderevent",
  "rawproviderpayload",
  "request",
  "sdp",
  "set-cookie",
  "setcookie",
  "stack",
  "stackname",
  "text",
  "token",
  "transcript",
  "turns",
]);

export function sanitizeDiagnosticPayload<Value>(value: Value): DiagnosticData {
  if (typeof value === "string") {
    return normalizeDiagnosticString(value);
  }

  if (Array.isArray(value)) {
    return value.slice(0, 8).map((item) => sanitizeDiagnosticPayload(item));
  }

  if (value !== null && typeof value === "object") {
    return withoutUndefined(
      Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          shouldDropDiagnosticKey(key) ? undefined : sanitizeDiagnosticPayload(item),
        ]),
      ),
    );
  }

  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    typeof value === "symbol" ||
    typeof value === "function"
  ) {
    return value;
  }

  return value === null ? null : undefined;
}

function shouldDropDiagnosticKey(key: string): boolean {
  return sensitiveDiagnosticKeys.has(key.replace(/_/g, "").toLowerCase());
}

function normalizeDiagnosticString<Value>(value: Value, fallback = ""): string {
  if (typeof value !== "string") {
    return fallback;
  }

  const normalized = value.trim().replace(/\s+/g, " ");

  if (normalized.length === 0) {
    return fallback;
  }

  return normalized.length > maxDiagnosticStringLength
    ? `${normalized.slice(0, maxDiagnosticStringLength - 3)}...`
    : normalized;
}
