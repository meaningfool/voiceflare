// How Lab reads its page's calls and answers their refusals (`LabRequests`,
// worker/shared/contracts/labApi.ts), #1376. The API decodes each endpoint's parameters and body
// before its handler; Lab has always read and refused them in its own way, which this keeps:
//
// - Lab reads a body only as JSON: a body whose `Content-Type` is not `application/json` is
//   refused as one that is not the endpoint's payload, and a Start's before anything else.
// - A Stop, a presence report and a new Run without a body are read as an empty object.
// - A body that is not the endpoint's payload is refused with the endpoint's own error, after the
//   checks Lab made before it read the body: its database, the Run the path names, and whether
//   the Run exists.
// - Every refusal is written as Lab writes its answers (labAnswers.ts).
import * as Effect from "effect/Effect";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";

import { LabRequests, type LabRouteRefused } from "../shared/contracts/labApi.ts";
import { labRefusalAnswer, labStatements, refused } from "./labAnswers.ts";
import { LabRoutes } from "./labRoutes.ts";
import { labStorageNotFound, storedRunId } from "./routes/labStorage.ts";
import {
  isPromptProvenance,
  labRunIdOf,
  queriedRunId,
  requireLabRun,
} from "./routes/labRuntime.ts";
import type { LabEnvironmentCapabilities } from "./types.ts";

type Params = Readonly<Record<string, string | undefined>>;

/** How Lab reads one endpoint's body. */
type BodyRead = Readonly<{
  /** The refusal of a body that is not JSON, before anything else; when not named, `unreadable`. */
  notJson?: LabRouteRefused;
  /** Whether Lab reads the request as one without a body, as an empty object. */
  bodyless?: (request: Request) => boolean;
  /** The refusal of a body that is not the payload, given the body's text and the request's URL. */
  unreadable: (text: string, params: Params, url: URL) => Effect.Effect<never, LabRouteRefused>;
}>;

const withoutBody = (request: Request) => request.body === null;

/** After Lab found its database: the refusal of an unreadable body. */
const stored =
  (
    env: LabEnvironmentCapabilities,
    error: string,
    before: (params: Params) => Effect.Effect<void, LabRouteRefused> = () => Effect.void,
  ) =>
  (_text: string, params: Params) =>
    Effect.gen(function* () {
      yield* labStatements(env);
      yield* before(params);

      return yield* refused(400, { error });
    });

/** A path whose Run or prompt is empty names no route; one whose Run holds only spaces names none. */
const namedRecord = (name: string, run: boolean) => (params: Params) =>
  Effect.gen(function* () {
    const param = params[name] ?? "";

    if (param === "") return yield* labStorageNotFound;

    if (run) yield* storedRunId(param);
  });

/** After Lab found the Run the path names: the refusal of an unreadable body. */
const ofRun =
  (env: LabEnvironmentCapabilities, error: string, existing: boolean) =>
  (_text: string, params: Params) =>
    Effect.gen(function* () {
      const runId = yield* labRunIdOf(params.runId ?? "");

      if (existing) yield* requireLabRun(env, runId);

      return yield* refused(400, { error });
    });

/**
 * A Start Lab cannot read: a body that is not a JSON object, or whose prompt provenance names no
 * prompt, which Lab refuses first.
 */
const unreadableStart = (text: string) => {
  const body = jsonObjectOf(text);

  return Effect.fail(
    refused(400, {
      error:
        body !== null &&
        body.promptProvenance !== undefined &&
        !isPromptProvenance(body.promptProvenance)
          ? "invalid_prompt_provenance"
          : "invalid_run_start_request",
    }),
  );
};

/** How Lab reads each endpoint's body, by the endpoint's name. */
const bodyReads = (env: LabEnvironmentCapabilities) =>
  new Map<string, BodyRead>(
    Object.entries({
      startRun: {
        notJson: refused(400, { error: "invalid_run_start_request" }),
        unreadable: unreadableStart,
      },
      continueConnection: { unreadable: ofRun(env, "invalid_connection_exchange", true) },
      stopRun: {
        bodyless: withoutBody,
        unreadable: ofRun(env, "invalid_runtime_completion_request", false),
      },
      reportMediaReady: { unreadable: ofRun(env, "invalid_runtime_media_ready_request", true) },
      reportPresence: {
        unreadable: (_text: string, _params: Params, url: URL) =>
          Effect.flatMap(queriedRunId(url.searchParams.get("runId")), () =>
            Effect.fail(refused(400, { error: "invalid_runtime_presence_request" })),
          ),
      },
      createPrompt: { unreadable: stored(env, "invalid_lab_prompt_request") },
      updatePrompt: {
        unreadable: stored(env, "invalid_lab_prompt_request", namedRecord("promptId", false)),
      },
      recordSetupFailure: {
        unreadable: stored(
          env,
          "invalid_lab_run_setup_failure_request",
          namedRecord("runId", true),
        ),
      },
    }),
  );

/** Whether a `Content-Type` names JSON: `application/json`, with or without parameters. */
const namesJson = (contentType: string | undefined) =>
  contentType?.split(";")[0]?.trim().toLowerCase() === "application/json";

/** The body's JSON object, or null when it is not one. */
const jsonObjectOf = (text: string): Readonly<Record<string, unknown>> | null => {
  try {
    const value: unknown = JSON.parse(text);

    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
};

function isRecord<Value>(value: Value): value is Value & Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** `LabRequests`: Lab's page's calls read, and refused, as Lab has always read and refused them. */
export const LabRequestsLive = Layer.effect(
  LabRequests,
  Effect.gen(function* () {
    const { env } = yield* LabRoutes;
    const reads = bodyReads(env);

    return LabRequests.of((httpEffect, { endpoint }) =>
      Effect.gen(function* () {
        const read = reads.get(endpoint.identifier);

        if (read === undefined) return yield* httpEffect;
        const { params } = yield* HttpRouter.RouteContext;
        const arrived = yield* HttpServerRequest.HttpServerRequest;
        const web = yield* Effect.orDie(HttpServerRequest.toWeb(arrived));

        const bodyless = read.bodyless?.(web) === true;

        if (!bodyless && !namesJson(arrived.headers["content-type"])) {
          if (read.notJson !== undefined) return yield* read.notJson;

          return yield* Effect.flatMap(Effect.orDie(arrived.text), (text) =>
            read.unreadable(text, params, new URL(web.url)),
          );
        }

        // A request without a body is read as an empty JSON object, whose own length and type
        // replace the ones the request named.
        const request = bodyless
          ? HttpServerRequest.fromWeb(
              new Request(web.url, {
                method: web.method,
                headers: {
                  ...Object.fromEntries(
                    Object.entries(arrived.headers).filter(
                      ([name]) => name !== "content-length" && name !== "content-type",
                    ),
                  ),
                  "content-type": "application/json",
                },
                body: "{}",
              }),
            )
          : arrived;

        return yield* Effect.provideService(
          httpEffect,
          HttpServerRequest.HttpServerRequest,
          request,
        ).pipe(
          Effect.catchIf(
            (error) => HttpApiError.HttpApiSchemaError.is(error) && error.kind === "Payload",
            () =>
              Effect.flatMap(Effect.orDie(request.text), (text) =>
                read.unreadable(text, params, new URL(web.url)),
              ),
          ),
        );
      }).pipe(Effect.catchTag("LabRouteRefused", (refusal) => labRefusalAnswer(env, refusal))),
    );
  }),
);
