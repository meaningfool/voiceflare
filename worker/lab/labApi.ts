// Lab's HTTP API (#1328, #1376): `/_api` as an `HttpApi`, with the same paths, statuses and bodies
// as before, beside Lab's health, CORS preflight and page. Lab answers only its own page: a
// request from another host or origin is refused before its router (labAccess.ts). The API's
// declaration, with each endpoint's paths, bodies and refusals, is the contract Lab's page builds
// its client from (worker/shared/contracts/labApi.ts, #1329). The API decodes each request's
// parameters and body (labRequests.ts); each endpoint's handler is Lab's route for it, which
// answers with the page's exact statuses and bodies (labAnswers.ts): Runtime's answers relayed,
// the event stream, and a Run's media WebSocket upgrade forwarded to Runtime.
import * as Http from "alchemy/Http";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as FindMyWay from "effect/http/FindMyWay";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { LabApi } from "../shared/contracts/labApi.ts";
import { corsHeaders, jsonResponse } from "../shared/http.ts";
import { handleHealth } from "../shared/routes/health.ts";
import { labAccessRefusal } from "./labAccess.ts";
import { webRequest } from "./labAnswers.ts";
import { LabRequestsLive } from "./labRequests.ts";
import { LabRoutes } from "./labRoutes.ts";
import {
  attachLabRunMedia,
  continueLabRunConnection,
  listLabConversationSelections,
  readLabRunStartup,
  readLabRuntimeHealth,
  relayLabRunEvents,
  reportLabRunMediaReady,
  reportLabRunPresence,
  startLabRun,
  stopLabRun,
} from "./routes/labRuntime.ts";
import {
  createPrompt,
  getRun,
  getStartRequest,
  listPrompts,
  listRuns,
  recordSetupFailure,
  updatePrompt,
} from "./routes/labStorage.ts";
import type { LabEnvironmentCapabilities, LabFetchBinding } from "./types.ts";

const RuntimeLive = HttpApiBuilder.group(LabApi, "runtime", (handlers) =>
  Effect.gen(function* () {
    const { env } = yield* LabRoutes;

    return handlers
      .handle("conversationSelections", () => listLabConversationSelections(env))
      .handle("health", () => readLabRuntimeHealth(env))
      .handle("startRun", ({ payload }) => startLabRun(env, payload))
      .handle("continueConnection", ({ params, payload }) =>
        continueLabRunConnection(env, params.runId, payload),
      )
      .handle("startup", ({ params }) => readLabRunStartup(env, params.runId))
      .handle("stopRun", ({ params, payload }) => stopLabRun(env, params.runId, payload))
      .handle("reportMediaReady", ({ params }) => reportLabRunMediaReady(env, params.runId))
      .handle("attachMedia", ({ params }) => attachLabRunMedia(env, params.runId))
      .handle("reportPresence", ({ query, payload }) =>
        reportLabRunPresence(env, query.runId, payload.mediaPresent),
      )
      .handle("events", () => relayLabRunEvents(env));
  }),
);

const StorageLive = HttpApiBuilder.group(LabApi, "storage", (handlers) =>
  Effect.gen(function* () {
    const { env } = yield* LabRoutes;

    return handlers
      .handle("listPrompts", () => listPrompts(env))
      .handle("createPrompt", ({ payload }) => createPrompt(env, payload))
      .handle("updatePrompt", ({ params, payload }) =>
        updatePrompt(env, params.promptId, payload.content),
      )
      .handle("listRuns", () => listRuns(env))
      .handle("getRun", ({ params }) => getRun(env, params.runId))
      .handle("getStartRequest", ({ params }) => getStartRequest(env, params.runId))
      .handle("recordSetupFailure", ({ params, payload }) =>
        recordSetupFailure(env, params.runId, payload.endedAt),
      );
  }),
);

const LabApiLive = HttpApiBuilder.layer(LabApi).pipe(
  Layer.provide([RuntimeLive, StorageLive]),
  Layer.provide(LabRequestsLive),
);

/** Lab's health, which the environment manager reads, with its bindings' presence. */
const health = (env: LabEnvironmentCapabilities) =>
  Effect.gen(function* () {
    const request = yield* webRequest;

    return HttpServerResponse.fromWeb(
      handleHealth(request, env, "lab", {
        hasRuntimeWorkerBinding: env.RUNTIME_WORKER !== undefined,
        hasLabDatabaseBinding: env.LAB_DB !== undefined,
      }),
    );
  });

/**
 * Every other request: a CORS preflight, the page's built files at `/` and under `/assets/`, a
 * browser's navigation to an unknown path, which gets an HTML 404, or Lab's JSON 404.
 */
const otherwise = (env: LabEnvironmentCapabilities) =>
  Effect.gen(function* () {
    const request = yield* webRequest;

    return HttpServerResponse.fromWeb(yield* answerOtherwise(request, env));
  });

function answerOtherwise(
  request: Request,
  env: LabEnvironmentCapabilities,
): Effect.Effect<Response> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS")
    return Effect.succeed(new Response(null, { status: 204, headers: corsHeaders(request, env) }));

  if (request.method === "GET" || request.method === "HEAD") {
    if (env.ASSETS !== undefined && (url.pathname === "/" || url.pathname.startsWith("/assets/")))
      return pageAsset(env.ASSETS, request);

    if (isBrowserNavigation(request)) return Effect.succeed(htmlNotFoundResponse(request));
  }

  return Effect.succeed(jsonResponse(request, env, { error: "not_found" }, 404));
}

/** One of the page's built files, from the Workers assets binding, whose `fetch` is a promise. */
const pageAsset = (assets: LabFetchBinding, request: Request): Effect.Effect<Response> =>
  Effect.promise(async () => assets.fetch(request));

/**
 * Paths match as written, as the routes always matched them: a trailing slash or another letter
 * case is another path.
 */
const labRouterConfig = FindMyWay.strictConfig;

/**
 * Lab's routes, with what each is given. The API's handlers read the environment when its layer
 * is built; the health and fallback routes are given it directly, since a route's handler reads
 * its services per request.
 */
const labRoutes = (env: LabEnvironmentCapabilities) =>
  Layer.mergeAll(
    LabApiLive,
    HttpRouter.add("GET", "/health", health(env)),
    HttpRouter.add("*", "/*", otherwise(env)),
  ).pipe(Layer.provide(Http.Platform), Layer.provide(Layer.succeed(LabRoutes, { env })));

/**
 * Lab's handler, as its Worker serves it: a request from anywhere but Lab's own page is refused
 * before its router (labAccess.ts).
 */
export const labHttp = (env: LabEnvironmentCapabilities) =>
  HttpRouter.toHttpEffect(labRoutes(env)).pipe(
    Effect.provideService(HttpRouter.RouterConfig, labRouterConfig),
    Effect.map((routes) =>
      Effect.flatMap(webRequest, (request) => {
        const refusal = labAccessRefusal(request, env);

        return refusal === null ? routes : Effect.succeed(HttpServerResponse.fromWeb(refusal));
      }),
    ),
  );

function isBrowserNavigation(request: Request): boolean {
  return (
    request.headers.get("Sec-Fetch-Mode") === "navigate" ||
    request.headers.get("Accept")?.includes("text/html") === true
  );
}

function htmlNotFoundResponse(request: Request): Response {
  return new Response(request.method === "HEAD" ? null : notFoundHtml(), {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function notFoundHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>404 Not Found</title>
  </head>
  <body>
    <h1>404 Not Found</h1>
  </body>
</html>`;
}
