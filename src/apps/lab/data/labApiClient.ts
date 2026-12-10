// Lab's page calls Lab's Worker through Effect's `HttpApiClient` (#1329), built from the `HttpApi`
// Lab serves (worker/shared/contracts/labApi.ts). Every answer is decoded with the API's schemas: an
// answer that does not match fails the call as `LabInvalidAnswer` and is not used. A status other
// than 2xx fails it as `LabRefusal`, with the `{ error, reason? }` body Lab's routes answer.
import { Cause, Data, Effect, Exit, Match, Option, Result, Schema } from "effect";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import {
  LabApi,
  type LabRouteRefused,
  type LabRunStart,
} from "../../../../worker/shared/contracts/labApi.ts";

export type LabFetch = typeof fetch;

/** Lab's API as the page calls it. */
export type LabApiClient = HttpApiClient.ForApi<typeof LabApi>;

/** Lab refused a call: its status, its body's error code and reason, its text and its headers. */
class LabRefusal extends Data.TaggedError("LabRefusal")<{
  readonly status: number;
  readonly code: string | null;
  readonly reason: string | null;
  readonly text: string;
  readonly headers: Headers.Headers;
}> {}

/** Lab answered with a body its API does not declare for that answer; the page uses none of it. */
class LabInvalidAnswer extends Data.TaggedError("LabInvalidAnswer")<{
  readonly cause: unknown;
}> {}

/** Lab could not be reached, or its answer could not be read. */
class LabUnreachable extends Data.TaggedError("LabUnreachable")<{
  readonly cause: unknown;
}> {}

export type LabCallError = LabRefusal | LabInvalidAnswer | LabUnreachable;

/** A refusal's body as Lab's routes answer it; any other body leaves code and reason empty. */
const RefusalBody = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
  }),
);

const decodeRefusalBody = Schema.decodeUnknownOption(RefusalBody);

const clients = new Map<string, LabApiClient>();

/** Lab's client at its base URL, built once from Lab's `HttpApi`. */
function clientAt(baseUrl: string): LabApiClient {
  const known = clients.get(baseUrl);

  if (known !== undefined) return known;

  const client = Effect.runSync(
    HttpApiClient.make(LabApi, { baseUrl, transformClient: HttpClient.filterStatusOk }).pipe(
      Effect.provide(FetchHttpClient.layer),
    ),
  );

  clients.set(baseUrl, client);

  return client;
}

/** Lab's endpoints' URLs at its base URL, for what the page opens itself: a WebSocket, a stream. */
export const labApiUrls = (baseUrl: string) => HttpApiClient.urlBuilder(LabApi, { baseUrl });

/** Lab's refusal, read from its answer's status, body and headers. */
const refusal = ({ response }: HttpClientError.StatusCodeError) =>
  Effect.map(
    Effect.orElseSucceed(response.text, () => ""),
    (text) => {
      const body = Option.getOrUndefined(decodeRefusalBody(text));

      return new LabRefusal({
        status: response.status,
        code: body?.error ?? null,
        reason: body?.reason ?? null,
        text,
        headers: response.headers,
      });
    },
  );

/**
 * How a call to Lab's API fails before the page tells its failures apart. The client fails any
 * status other than 2xx before it decodes the answer, so it reads a refusal from the answer itself;
 * a refusal decoded with the API's declarations reads the same way.
 */
export type LabClientFailure =
  | HttpClientError.HttpClientError
  | Schema.SchemaError
  | LabRouteRefused;

/** Lab's refusal, as the API's declarations decode it. */
const declaredRefusal = ({ status, body, headers }: LabRouteRefused) =>
  Effect.fail(
    new LabRefusal({
      status,
      code: body.error,
      reason: typeof body.reason === "string" ? body.reason : null,
      text: JSON.stringify(body),
      headers: Headers.fromInput(headers),
    }),
  );

/** A failed call to Lab's API, as the page tells its failures apart. */
const toLabCallError = (error: HttpClientError.HttpClientError) =>
  Match.value(error.reason).pipe(
    Match.tag("StatusCodeError", (reason) => Effect.flatMap(refusal(reason), Effect.fail)),
    Match.tag("DecodeError", "EmptyBodyError", () =>
      Effect.fail(new LabInvalidAnswer({ cause: error })),
    ),
    Match.orElse((reason) => Effect.fail(new LabUnreachable({ cause: reason.cause ?? error }))),
  );

/** One call to Lab's API at its base URL, failing as a refusal, an invalid answer or no answer. */
export function callLab<A>(
  baseUrl: string,
  call: (lab: LabApiClient) => Effect.Effect<A, LabClientFailure>,
): Effect.Effect<A, LabCallError> {
  return Effect.suspend(() => call(clientAt(baseUrl))).pipe(
    Effect.catchTags({
      SchemaError: (error) => Effect.fail(new LabInvalidAnswer({ cause: error })),
      HttpClientError: toLabCallError,
      LabRouteRefused: declaredRefusal,
    }),
    // No trace headers: Lab's CORS allows only `Content-Type`, and its page may be another origin.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );
}

export type RunLabOptions = Readonly<{
  /** The page's `fetch`; a test gives its own. */
  fetchImpl?: LabFetch | undefined;
  /** Aborting it interrupts the call; the Promise then rejects with the signal's reason. */
  signal?: AbortSignal | undefined;
}>;

const pageFetch: LabFetch = (input, init) => globalThis.fetch(input, init);

/** Runs a call to Lab for the page's Promise-based code: its value, or its failure thrown. */
export async function runLab<A, E>(
  effect: Effect.Effect<A, E>,
  options: RunLabOptions = {},
): Promise<A> {
  const { fetchImpl, signal } = options;

  const exit = await Effect.runPromiseExit(
    // The page's `fetch` as it stands at the call, which a test may replace.
    Effect.provideService(effect, FetchHttpClient.Fetch, fetchImpl ?? pageFetch),
    signal === undefined ? undefined : { signal },
  );

  if (Exit.isSuccess(exit)) return exit.value;

  if (signal?.aborted === true && Cause.hasInterruptsOnly(exit.cause)) throw signal.reason;

  throw Cause.squash(exit.cause);
}

/**
 * A call to Lab from one of the page's stores: its value, or an `Error` the page shows, named by
 * the call's `label` when Lab's answer was not the API's.
 */
export function requestLab<A>(
  baseUrl: string,
  label: string,
  call: (lab: LabApiClient) => Effect.Effect<A, LabClientFailure>,
  options: RunLabOptions = {},
): Promise<A> {
  return requestFromStore(baseUrl, label, (url) => callLab(url, call), options);
}

/** As {@link requestLab}, for a record Lab may not hold: null when Lab answers 404. */
export function findInLab<A>(
  baseUrl: string,
  label: string,
  call: (lab: LabApiClient) => Effect.Effect<A, LabClientFailure>,
  options: RunLabOptions = {},
): Promise<A | null> {
  return requestFromStore(
    baseUrl,
    label,
    (url) =>
      callLab(url, call).pipe(
        Effect.catchTag("LabRefusal", (refused) =>
          refused.status === 404 ? Effect.succeed(null) : Effect.fail(refused),
        ),
      ),
    options,
  );
}

function requestFromStore<A>(
  baseUrl: string,
  label: string,
  call: (baseUrl: string) => Effect.Effect<A, LabCallError>,
  options: RunLabOptions,
): Promise<A> {
  const trimmed = baseUrl.trim();

  if (trimmed.length === 0)
    return Promise.reject(
      new Error("Set VITE_LAB_WORKER_URL before using the Interview Lab Worker."),
    );

  return runLab(call(trimmed).pipe(Effect.mapError((error) => storeError(error, label))), options);
}

/** A store's failure as the page shows it: Lab's error code, or what went wrong with the call. */
const storeError = (error: LabCallError, label: string): Error =>
  Match.value(error).pipe(
    Match.tagsExhaustive({
      LabRefusal: (refused) =>
        new Error(
          refused.code ?? `Interview Lab Worker request failed with status ${refused.status}.`,
        ),
      LabInvalidAnswer: ({ cause }) =>
        new Error(`Interview Lab Worker returned an invalid response for ${label}.`, { cause }),
      LabUnreachable: ({ cause }) =>
        new Error(`Interview Lab Worker could not be reached for ${label}.`, { cause }),
    }),
  );

/** Decodes Lab's answer to a Run's start with the API's schema. */
const decodeRunStartAnswer = HttpApiClient.decodeResponse(LabApi, {
  group: "runtime",
  endpoint: "startRun",
});

/** An accepted connection, as Lab's API declares a start's answer: one per connection profile. */
type RunStartReply = Effect.Success<ReturnType<typeof decodeRunStartAnswer>>;

/** Whether an accepted connection is `realtime-v1`'s: OpenAI's answer to the page's offer. */
export const isRealtimeStartReply = (
  reply: RunStartReply,
): reply is Extract<RunStartReply, Readonly<{ reply: Readonly<{ sdp: string }> }>> =>
  "sdp" in reply.reply;

/** Why a start's accepted answer cannot be used: its body could not be read, or is not the API's. */
type RunStartReplyFailure = "unreadable" | "invalid";

/**
 * Lab's answer to a Run's start. Its headers name the Run Lab allocated, even when Lab refused the
 * start or its body cannot be used, so the page reads them before the body.
 */
export type RunStartAnswer = Readonly<{ headers: Headers.Headers }> &
  (
    | Readonly<{ refusal: LabRefusal }>
    | Readonly<{
        refusal: null;
        status: number;
        /** The accepted connection, or why the body cannot be used. */
        reply: () => Promise<Result.Result<RunStartReply, RunStartReplyFailure>>;
      }>
  );

/**
 * Starts a Run through Lab. It rejects with `fetch`'s failure when Lab cannot be reached, and with
 * the signal's reason when the signal aborts it.
 */
export async function startLabRun(
  baseUrl: string,
  payload: typeof LabRunStart.Type,
  options: RunLabOptions = {},
): Promise<RunStartAnswer> {
  const answered = await runLab(
    Effect.result(
      callLab(baseUrl, (lab) => lab.runtime.startRun({ payload, responseMode: "response-only" })),
    ),
    options,
  );

  if (Result.isSuccess(answered)) {
    const response = answered.success;

    return {
      headers: response.headers,
      refusal: null,
      status: response.status,
      reply: () =>
        runLab(
          Effect.result(
            decodeRunStartAnswer(response).pipe(
              Effect.catchTags({
                SchemaError: () => Effect.fail<RunStartReplyFailure>("invalid"),
                HttpClientError: () => Effect.fail<RunStartReplyFailure>("unreadable"),
                // An accepted answer is no refusal; one that decodes as a refusal is not the API's.
                LabRouteRefused: () => Effect.fail<RunStartReplyFailure>("invalid"),
              }),
            ),
          ),
        ),
    };
  }

  return await Match.value(answered.failure).pipe(
    Match.tagsExhaustive({
      LabRefusal: (refused) => Promise.resolve({ headers: refused.headers, refusal: refused }),
      LabUnreachable: ({ cause }) => Promise.reject(cause),
      LabInvalidAnswer: ({ cause }) =>
        Promise.reject(new Error("Lab's answer to the start could not be used.", { cause })),
    }),
  );
}

/** The Lab Run a start's answer names in its headers, which Lab sets once it allocated one. */
const RunHeaders = Schema.Struct({
  "x-lab-run-id": Schema.Trim.check(Schema.isNonEmpty()),
  "x-lab-run-started-at": Schema.Trim.check(Schema.isPattern(/^[0-9]+$/)).pipe(
    Schema.decodeTo(Schema.FiniteFromString),
    Schema.decodeTo(Schema.Int),
  ),
});

const decodeRunHeaders = Schema.decodeUnknownOption(RunHeaders);

/** The Lab Run an answer's headers name, or none. */
export function labRunOf(headers: unknown): Readonly<{ runId: string; startedAt: number }> | null {
  return Option.match(decodeRunHeaders(headers), {
    onNone: () => null,
    onSome: (run) => ({ runId: run["x-lab-run-id"], startedAt: run["x-lab-run-started-at"] }),
  });
}
