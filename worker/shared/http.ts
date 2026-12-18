export interface HttpEnvironment {
  readonly ALLOWED_ORIGIN?: string;
}

export interface UndefinedEntries<Value> {
  readonly [key: string]: Value | undefined;
}

export interface DefinedEntries<Value> {
  [key: string]: Value;
}

/** The loopback host names: `localhost`, `127.0.0.1` and `[::1]`, as a URL's `hostname` reads. */
const loopbackHostnames = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether a URL's `hostname` names this machine's loopback interface. */
export const isLoopbackHostname = (hostname: string): boolean =>
  loopbackHostnames.has(hostname.toLowerCase());

/** The origin `env` configures for cross-origin pages, if any: a string, as `ALLOWED_ORIGIN`. */
export const configuredOrigin = <Environment extends object>(
  env: Environment & HttpEnvironment,
): string | null =>
  "ALLOWED_ORIGIN" in env && typeof env.ALLOWED_ORIGIN === "string" && env.ALLOWED_ORIGIN !== ""
    ? env.ALLOWED_ORIGIN
    : null;

/**
 * CORS headers for `request`. `Access-Control-Allow-Origin` names the configured origin, and only
 * for a request from it; without a configured origin, or for a request from another origin, no
 * page is allowed, and no wildcard is ever sent. `exposedHeaders` are the caller's own response
 * headers its browser reads besides Location.
 */
export function corsHeaders<Environment extends object>(
  request: Request,
  env: Environment & HttpEnvironment,
  exposedHeaders: readonly string[] = [],
): Headers {
  const headers = new Headers();
  const allowedOrigin = configuredOrigin(env);

  if (allowedOrigin !== null && request.headers.get("Origin") === allowedOrigin)
    headers.set("Access-Control-Allow-Origin", allowedOrigin);
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Methods", "GET,POST,PATCH,OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Expose-Headers", ["Location", ...exposedHeaders].join(","));

  return headers;
}

export function jsonResponse<Environment extends object, Data>(
  request: Request,
  env: Environment & HttpEnvironment,
  data: Data,
  status = 200,
  exposedHeaders: readonly string[] = [],
): Response {
  const headers = corsHeaders(request, env, exposedHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");

  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers,
  });
}

export function safeString<Value>(value: Value, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : fallback;
}

export function withoutUndefined<Value>(object: UndefinedEntries<Value>): DefinedEntries<Value> {
  const definedEntries: DefinedEntries<Value> = {};

  for (const [key, value] of Object.entries(object)) {
    if (value === undefined) continue;
    Object.defineProperty(definedEntries, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  }

  return definedEntries;
}
