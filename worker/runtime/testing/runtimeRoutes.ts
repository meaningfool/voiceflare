// Runtime's former HTTP routes, for the tests and test compositions whose fixtures still speak
// them. Runtime serves typed RPC methods (worker/shared/contracts/runtime.ts) and answers no route
// but its reads (`localRuntimeReads` in worker/runtimeWorker.ts); these turn between the two in
// both directions:
//
// - `routedLabMethods` is a fake Runtime whose answers a test writes as the routes' responses:
//   each method makes the request its route took and reads the answer.
// - `runtimeRoutes` serves Runtime's real methods over those routes, so a fixture's request
//   reaches Runtime's methods, and through them the Run's controller.
//
// Each answer crosses as the routes answered it: a refusal as its status, with its error code, a
// connection's Run, exchange and acceptance, and Runtime's own failure's message.
import { Effect, Option, Schema } from "effect";
import type { Mutable } from "effect/Types";

import { decodeRuntimeRequiredStopAcknowledgement } from "../../shared/contracts/applicationStartup.ts";
import {
  conversationInputCheckPath,
  decodeConversationCatalog,
} from "../../shared/contracts/conversationSelection.ts";
import {
  RuntimeRefused,
  runStopStatus,
  type LabRuntimeMethods,
  type RunEventsQuery,
  type RunMethods,
  type RunPresenceAnswer,
  type RunStopAnswer,
  type RuntimeHealth,
} from "../../shared/contracts/runtime.ts";
import { decodeRuntimeConnectionResult } from "../../shared/contracts/runtimeConnection.ts";
import { parseRuntimeStartRequest } from "../../shared/contracts/runtimeStart.ts";

/** Runtime's routes, answering one request of an operation. */
export type RuntimeRoute = (request: Request) => Effect.Effect<Response>;

/**
 * What the routes serve of a local Runtime: Lab's methods, and a Run's Start acceptance as its
 * controller resolves it.
 */
export type LocalRuntimeMethods = LabRuntimeMethods &
  Readonly<{
    resolveStartAcceptance: (
      runId: string,
    ) => Effect.Effect<"accepted" | "not_accepted", RuntimeRefused>;
  }>;

/** The routes' origin in tests: the routes read only a request's path, method, headers and body. */
const routeOrigin = "https://runtime.test";

/**
 * A refused request's body as the routes answer it: its error code, and, as each route answers
 * them, a failure's message and a connection's Run, exchange and acceptance.
 */
const RouteFailure = Schema.Struct({
  error: Schema.String,
  message: Schema.optionalKey(Schema.String),
  acceptance: Schema.optionalKey(Schema.Literals(["accepted", "not_accepted", "unresolved"])),
  runId: Schema.optionalKey(Schema.String),
  exchangeId: Schema.optionalKey(Schema.String),
});

const decodeRouteFailure = Schema.decodeUnknownOption(Schema.fromJsonString(RouteFailure), {
  onExcessProperty: "error",
});

const isJson = (response: Response) =>
  response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() === "application/json";

/** The refusal a route answered: its status, and its body's fields when it names an error. */
const refusal = (response: Response) =>
  Effect.map(
    Effect.promise(() => response.text()),
    (text) =>
      new RuntimeRefused(
        Option.match(isJson(response) ? decodeRouteFailure(text) : Option.none(), {
          onSome: ({ message, ...failure }) =>
            message === undefined
              ? { status: response.status, ...failure }
              : { status: response.status, ...failure, detail: message },
          onNone: () => ({ status: response.status }),
        }),
      ),
  );

/** A route's answer: its body's JSON read by `read` when it succeeded, else its refusal. */
const answered = <Value>(
  response: Response,
  read: (json: unknown) => Value,
): Effect.Effect<Value, RuntimeRefused> =>
  response.ok
    ? Effect.flatMap(
        Effect.promise(() => response.text()),
        (text) => Effect.sync(() => read(text.length === 0 ? null : JSON.parse(text))),
      )
    : Effect.flatMap(refusal(response), Effect.fail);

const post = <Body>(path: string, body: Body, application?: "lab") =>
  new Request(`${routeOrigin}${path}`, {
    method: "POST",
    headers:
      application === undefined
        ? { "Content-Type": "application/json" }
        : { "Content-Type": "application/json", "X-Runtime-Application": application },
    body: JSON.stringify(body),
  });

const get = (path: string) => new Request(`${routeOrigin}${path}`);

const controllerPath = (runId: string, operation: string) =>
  `/_runtime/controllers/${encodeURIComponent(runId)}/${operation}`;

/** The query a Run's event stream is opened with, as text. */
const eventsQuery = (query: RunEventsQuery) =>
  new URLSearchParams(
    Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined),
  ).toString();

/** A Stop's and a presence report's answers, as the routes answer them. */
const StopAnswer = Schema.Struct({
  accepted: Schema.Boolean,
  ending: Schema.Boolean,
  idempotent: Schema.Boolean,
  conflict: Schema.Boolean,
  state: Schema.Unknown,
  completion: Schema.optionalKey(Schema.Unknown),
});

const PresenceAnswer = Schema.Struct({ accepted: Schema.Boolean, state: Schema.Unknown });

const Health = Schema.Struct({ ok: Schema.Literal(true), service: Schema.String });

/** The operations on a Run, answered by a test's routes. */
function routedRunMethods(route: RuntimeRoute): RunMethods {
  const call = <Value>(request: Request, read: (json: unknown) => Value) =>
    Effect.flatMap(route(request), (response) => answered(response, read));

  return {
    continueConnection: (runId, connection) =>
      call(post(controllerPath(runId, "connection"), { runId, connection }), (json) =>
        decodeRuntimeConnectionResult(json),
      ),
    stopRun: (runId, stop) =>
      call(post(controllerPath(runId, "complete"), stop), (json): RunStopAnswer =>
        Schema.decodeUnknownSync(StopAnswer)(json),
      ),
    reportPresence: (runId, mediaPresent) =>
      call(post(controllerPath(runId, "presence"), { mediaPresent }), (json): RunPresenceAnswer =>
        Schema.decodeUnknownSync(PresenceAnswer)(json),
      ),
    reportMediaReady: (runId) =>
      call(post(controllerPath(runId, "media-ready"), { runId }), () => ({ ok: true as const })),
    stopFailedStart: (runId) =>
      call(
        post(controllerPath(runId, "required-stop"), {
          runId,
          reason: "application_startup_failed",
        }),
        (json) => decodeRuntimeRequiredStopAcknowledgement(json),
      ),
    openRunEvents: (runId, query) =>
      Effect.flatMap(
        route(get(`${controllerPath(runId, "events")}?${eventsQuery(query)}`)),
        (response): Effect.Effect<ReadableStream<Uint8Array>, RuntimeRefused> =>
          response.ok && response.body !== null
            ? Effect.succeed(response.body)
            : Effect.flatMap(refusal(response), Effect.fail),
      ),
    checkHealth: () =>
      call(get("/health"), (json): RuntimeHealth => Schema.decodeUnknownSync(Health)(json)),
  };
}

/** Lab's methods, answered by a test's routes. */
export function routedLabMethods(route: RuntimeRoute): LabRuntimeMethods {
  const call = <Value>(request: Request, read: (json: unknown) => Value) =>
    Effect.flatMap(route(request), (response) => answered(response, read));

  return {
    ...routedRunMethods(route),
    listConversationSelections: () =>
      call(get("/_runtime/conversation-selections"), (json) => decodeConversationCatalog(json)),
    checkConversationInput: (check) => call(post(conversationInputCheckPath, check), () => null),
    startLabRun: (start) =>
      call(post(controllerPath(start.runId, "connection"), start, "lab"), (json) =>
        decodeRuntimeConnectionResult(json),
      ),
  };
}

const json = <Value>(value: Value, status = 200) => Response.json(value, { status });

/** A refusal's body as the routes answered it. */
type RefusalBody = {
  error: string;
  message?: string;
  acceptance?: "accepted" | "not_accepted" | "unresolved";
  runId?: string;
  exchangeId?: string;
};

/** A refusal as the routes answered it. */
const refusalResponse = ({
  status,
  error,
  detail,
  acceptance,
  runId,
  exchangeId,
}: RuntimeRefused) => {
  if (error === undefined) return new Response(null, { status });

  const body: RefusalBody = { error };

  if (detail !== undefined) body.message = detail;

  if (acceptance !== undefined) body.acceptance = acceptance;

  if (runId !== undefined) body.runId = runId;

  if (exchangeId !== undefined) body.exchangeId = exchangeId;

  return json(body, status);
};

/** A method's answer as its route answered it: its value as JSON, or its refusal. */
const routeAnswer = <Value>(
  method: Effect.Effect<Value, RuntimeRefused>,
  respond: (value: Value) => Response = (value) => json(value),
): Promise<Response> =>
  Effect.runPromise(
    method.pipe(
      Effect.map(respond),
      Effect.catch((refused) => Effect.succeed(refusalResponse(refused))),
      Effect.catchDefect(() => Effect.succeed(json({ error: "runtime_controller_failed" }, 500))),
    ),
  );

/** A request's JSON object, or none when its body holds none. */
async function bodyOf(request: Request): Promise<Readonly<Record<string, unknown>> | null> {
  try {
    const value: unknown = await request.json();

    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? { ...value }
      : null;
  } catch {
    return null;
  }
}

/**
 * Runtime's methods as a request reaches them, with whatever its body held: each method decodes
 * what it is given and refuses what it cannot read, as the routes did. Runtime's own methods are
 * these as they are.
 */
type AsSent = {
  checkConversationInput?(check: unknown): ReturnType<LabRuntimeMethods["checkConversationInput"]>;
  continueConnection(
    runId: string,
    connection: unknown,
  ): ReturnType<RunMethods["continueConnection"]>;
  startLabRun?(start: unknown): ReturnType<LabRuntimeMethods["startLabRun"]>;
  stopRun(runId: string, stop: unknown): ReturnType<RunMethods["stopRun"]>;
  reportPresence(runId: string, mediaPresent: unknown): ReturnType<RunMethods["reportPresence"]>;
};

/**
 * Runtime's real methods over its former routes: `methods` answers each operation, and `reads` a
 * local Runtime's reads of a Run's state, its diagnostics and its media upgrade. A Start names its
 * application with `X-Runtime-Application`. Any other request answers `not_found`.
 */
export function runtimeRoutes(
  methods: Partial<LocalRuntimeMethods> & Pick<LocalRuntimeMethods, keyof RunMethods>,
  reads: (request: Request) => Effect.Effect<Response>,
) {
  const sent: AsSent = methods;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const unavailable = () => json({ error: "not_found" }, 404);

    if (route === "GET /health") return routeAnswer(methods.checkHealth());

    if (route === "GET /_runtime/conversation-selections")
      return methods.listConversationSelections === undefined
        ? unavailable()
        : routeAnswer(methods.listConversationSelections());

    if (route === `POST ${conversationInputCheckPath}`) {
      if (sent.checkConversationInput === undefined) return unavailable();

      const check: unknown = await request.json().catch(() => undefined);

      return routeAnswer(
        sent.checkConversationInput(check),
        () => new Response(null, { status: 204 }),
      );
    }

    const segments = url.pathname.split("/").filter(Boolean);

    if (segments[0] !== "_runtime" || segments[1] !== "controllers" || segments.length < 3)
      return unavailable();

    let runId: string;

    try {
      runId = decodeURIComponent(segments[2] ?? "").trim();
    } catch {
      return json({ error: "invalid_runtime_controller_request" }, 400);
    }

    if (runId.length === 0) return json({ error: "missing_run_id" }, 400);

    const operation = segments[3] ?? "";

    if (request.method === "GET" && operation === "events") {
      const query: Mutable<RunEventsQuery> = {};
      const durationMs = url.searchParams.get("durationMs");
      const sessionId = url.searchParams.get("sessionId");

      if (durationMs !== null) query.durationMs = durationMs;

      if (sessionId !== null) query.sessionId = sessionId;

      return routeAnswer(
        methods.openRunEvents(runId, query),
        (events) =>
          new Response(events, {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-store",
            },
          }),
      );
    }

    if (request.method === "GET") return Effect.runPromise(reads(request));

    if (request.method !== "POST" || segments.length !== 4) return unavailable();

    const body = await bodyOf(request);

    if (body === null)
      return json(
        operation === "connection"
          ? { error: "invalid_runtime_controller_request", acceptance: "not_accepted" }
          : { error: "invalid_runtime_controller_request" },
        400,
      );

    switch (operation) {
      case "connection": {
        if (body.execution === undefined)
          return routeAnswer(sent.continueConnection(runId, body.connection));

        const start = { ...body, runId };
        const application = request.headers.get("X-Runtime-Application");

        if (application === "lab" && sent.startLabRun !== undefined)
          return routeAnswer(sent.startLabRun(start));

        // A Start whose application names none Runtime serves, refused as the routes refused it.
        const parsed = parseRuntimeStartRequest(start);

        if (!parsed.ok) return json({ error: parsed.error, acceptance: "not_accepted" }, 400);

        return json(
          {
            error:
              parsed.value.deliveryTarget === undefined
                ? "runtime_delivery_unconfigured"
                : "runtime_delivery_application_mismatch",
            acceptance: "not_accepted",
          },
          400,
        );
      }

      case "complete":
        return routeAnswer(sent.stopRun(runId, body), (stopped) =>
          json(stopped, runStopStatus(stopped)),
        );

      case "presence":
        return routeAnswer(sent.reportPresence(runId, body.mediaPresent));

      case "media-ready":
        return routeAnswer(methods.reportMediaReady(runId));

      case "required-stop":
        return routeAnswer(methods.stopFailedStart(runId));

      case "resolve-application-acceptance":
        return methods.resolveStartAcceptance === undefined
          ? unavailable()
          : routeAnswer(methods.resolveStartAcceptance(runId), (acceptance) =>
              json({ runId, acceptance }),
            );

      default:
        return unavailable();
    }
  };
}
