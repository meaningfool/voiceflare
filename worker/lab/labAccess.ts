// Who Lab answers (`labAccessRefusal`), checked before its router, for every request its Worker
// serves: Lab runs on the developer's machine and answers only its own page there.
//
// - The request's `Host` names the loopback interface (`localhost`, `127.0.0.1` or `[::1]`) on
//   Lab's port, when its stage fixes one (`LAB_PORT`).
// - Its `Origin`, when it has one, is Lab's own, the origin its `Host` names, or the one extra
//   local origin the developer configured (`ALLOWED_ORIGIN`, `pnpm dev --allow-origin`), which
//   must itself be a loopback origin.
//
// Anything else is refused with 403 and no CORS header, before any route reads it.
import { configuredOrigin, isLoopbackHostname } from "../shared/http.ts";
import type { LabEnvironmentCapabilities } from "./types.ts";

/** A URL's port, its scheme's default when it names none. */
const portOf = (url: URL) =>
  url.port !== "" ? url.port : url.protocol === "https:" ? "443" : "80";

/** The extra local origin the developer configured, when it is a loopback origin as written. */
const allowedLocalOrigin = (env: LabEnvironmentCapabilities): string | null => {
  const configured = configuredOrigin(env);

  if (configured === null || !URL.canParse(configured)) return null;
  const url = new URL(configured);

  return url.origin === configured && isLoopbackHostname(url.hostname) ? configured : null;
};

const refusal = (error: string) =>
  Response.json(
    { error },
    { status: 403, headers: { "Cache-Control": "no-store", Vary: "Origin" } },
  );

/** Lab's refusal of a request from anywhere but its own page, or null when Lab answers it. */
export function labAccessRefusal(
  request: Request,
  env: LabEnvironmentCapabilities,
): Response | null {
  const url = new URL(request.url);

  if (
    !isLoopbackHostname(url.hostname) ||
    (env.LAB_PORT !== undefined && portOf(url) !== String(env.LAB_PORT))
  )
    return refusal("lab_host_forbidden");
  const origin = request.headers.get("Origin");

  if (origin !== null && origin !== url.origin && origin !== allowedLocalOrigin(env))
    return refusal("lab_origin_forbidden");

  return null;
}
