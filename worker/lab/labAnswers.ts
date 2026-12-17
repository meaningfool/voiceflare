// How Lab's routes answer its page (#1376). Lab writes its own answers and refusals as the page has
// always read them: JSON indented two spaces, never stored, and with Lab's CORS headers. Secrets are
// redacted from them, except from what a person wrote or said, which Lab answers as it stores it
// (`labContent`). Runtime's answers are relayed as Runtime gave them (routes/labRuntime.ts).
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { LabRouteRefused, type LabRefusalHeaders } from "../shared/contracts/labApi.ts";
import { corsHeaders, redactSecrets } from "../shared/http.ts";
import { overLabDatabase } from "./persistence/labDatabase.ts";
import type { LabEnvironmentCapabilities } from "./types.ts";

/** The request as it arrived, which Lab's routes serve on the web platform only. */
export const webRequest = Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
  Effect.orDie(HttpServerRequest.toWeb(request)),
);

/** Lab's CORS headers for the request's page, which also expose `exposed` to it. */
export const labCorsHeaders = (env: LabEnvironmentCapabilities, exposed: readonly string[] = []) =>
  Effect.map(webRequest, (request) => corsHeaders(request, env, exposed));

/** Lab's own answer: `data` as JSON with `status`, its secrets redacted. */
export const labJson = <Data>(
  env: LabEnvironmentCapabilities,
  data: Data,
  status = 200,
  exposed: readonly string[] = [],
) => labContent(env, redactSecrets(data), status, exposed);

/**
 * Lab's own answer of what a person wrote or said, such as a prompt, a saved Start or a transcript:
 * `content` as JSON with `status`, exactly as Lab stores it. The page saves back what it reads, so a
 * change made here would end up stored.
 */
export const labContent = <Content>(
  env: LabEnvironmentCapabilities,
  content: Content,
  status = 200,
  exposed: readonly string[] = [],
) =>
  Effect.map(labCorsHeaders(env, exposed), (headers) => {
    headers.set("Cache-Control", "no-store");

    return HttpServerResponse.text(JSON.stringify(content, null, 2), {
      status,
      contentType: "application/json; charset=utf-8",
      headers: Headers.fromInput(headers),
    });
  });

/** Lab's route refuses the page's call with `status`, `body` and `headers`. */
export const refused = (
  status: number,
  body: LabRouteRefused["body"],
  headers: LabRefusalHeaders = {},
) => new LabRouteRefused({ status, body, headers });

const labRunHeaderNames = ["X-Lab-Run-Id", "X-Lab-Run-Started-At"];

/** The Run a start allocated, which the page reads from an answer's headers. */
export type LabRunIdentity = Readonly<{ runId: string; startedAt: number }>;

/** The headers that name the Run a start allocated. */
export const labRunHeaders = (labRun: LabRunIdentity): LabRefusalHeaders => ({
  "x-lab-run-id": labRun.runId,
  "x-lab-run-started-at": String(labRun.startedAt),
});

/** A refusal's answer, with the Run a start allocated exposed to the page when it names one. */
export const labRefusalAnswer = (env: LabEnvironmentCapabilities, refusal: LabRouteRefused) =>
  Effect.map(
    labJson(
      env,
      refusal.body,
      refusal.status,
      refusal.headers["x-lab-run-id"] === undefined ? [] : labRunHeaderNames,
    ),
    HttpServerResponse.setHeaders(refusal.headers),
  );

/** `response` with the Run a start allocated, which the page reads from its headers. */
export const withLabRun =
  (labRun: LabRunIdentity) => (response: HttpServerResponse.HttpServerResponse) => {
    const exposed = new Set(
      (response.headers["access-control-expose-headers"] ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    );

    for (const name of labRunHeaderNames) exposed.add(name);

    return HttpServerResponse.setHeaders(response, {
      ...labRunHeaders(labRun),
      "access-control-expose-headers": [...exposed].join(","),
    });
  };

/** Lab's statements over its database, each in a scope of its own. */
export type LabStatementsRunner = ReturnType<typeof overLabDatabase>;

/** Lab's database for a route, or Lab's refusal when Lab has none. */
export const labStatements = (
  env: LabEnvironmentCapabilities,
): Effect.Effect<LabStatementsRunner, LabRouteRefused> =>
  env.LAB_DB === undefined
    ? Effect.fail(refused(500, { error: "missing_lab_database" }))
    : Effect.succeed(overLabDatabase(env.LAB_DB));

/** Fails with `refusal` when `effect` fails or dies, as Lab's routes refuse a failed statement. */
export const refusingFailure =
  (refusal: LabRouteRefused) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, LabRouteRefused, R> =>
    effect.pipe(
      Effect.orDie,
      Effect.catchDefect(() => Effect.fail(refusal)),
    );
