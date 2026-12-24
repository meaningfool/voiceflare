import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Effect, Redacted, Result } from "effect";
import type { HttpServerError } from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { ExecutionOffer, RuntimeDeclaration } from "./runtime-core/host/declaration.ts";
import type { RunControllerMethods } from "./runtime-core/host/operations.ts";
import {
  checkSelectionInput,
  hostCredentialNames,
  selectionCatalog,
  type HostCredentialValues,
} from "./runtime-core/host/selections.ts";
import {
  decodeConversationInputCheck,
  isMissingCredentialsRefusal,
  missingCredentialsRefusal,
} from "./shared/contracts/conversationSelection.ts";
import { isLoopbackHostname } from "./shared/http.ts";
import {
  RuntimeRefused,
  type ApplicationRuntimeMethods,
  type RpcClient,
} from "./shared/contracts/runtime.ts";
import {
  decodeRuntimeConnectionValidationRequest,
  type ConnectionSetup,
  type RuntimeConnectionExchange,
} from "./shared/contracts/runtimeConnection.ts";
import { readRuntimeCredentials, type RuntimeKeys } from "./runtime/types.ts";

const runtimeServiceName = "runtime";

/** A Run's controller, by run id, as Runtime's Worker calls it over its typed RPC stub. */
export type RunControllers = (runId: string) => RpcClient<RunControllerMethods>;

/** Where a Runtime's Run controllers' objects are created and stored, such as `eu`. */
export type RuntimeJurisdiction = Cloudflare.Workers.DurableObjectJurisdiction;

/** Runtime's operations that reach no Run: they answer from the combinations it declares. */
export type RuntimeOperations = Pick<
  ApplicationRuntimeMethods,
  "checkHealth" | "listConversationSelections" | "checkConversationInput" | "checkConnection"
>;

/** A connection's refusal, as Runtime answers its check: 503 when no execution can start it. */
const connectionRefused = (code: string) =>
  new RuntimeRefused({ status: isMissingCredentialsRefusal(code) ? 503 : 400, error: code });

/**
 * The credentials a combination lacks to start: those of each part its execution offers it on
 * whose providers Runtime holds no credential, set and not empty. None when each part has a
 * provider whose credential Runtime holds, as the catalog decides whether a combination can start.
 */
const lackedCredentials = (offer: ExecutionOffer, credentials: HostCredentialValues) => {
  const holds = (name: string) => {
    const credential = credentials[name];

    return credential !== undefined && Redacted.value(credential).length > 0;
  };

  return [
    ...new Set(
      offer.parts
        .filter(({ providers }) => !providers.some(({ credential }) => holds(credential)))
        .flatMap(({ providers }) => providers.map(({ credential }) => credential)),
    ),
  ];
};

/**
 * The setup that checks a connection in `profile` before any Run selects a combination: that of
 * the first declared combination whose execution accepts the profile and which can start. A
 * profile no declared execution accepts is refused with `connection_profile_unavailable`; one
 * whose combinations all lack credentials, with `missingCredentialsRefusal` naming those the first
 * of them lacks.
 */
const connectionSetupFor = (
  declaration: RuntimeDeclaration,
  profile: string,
  credentials: HostCredentialValues,
): Effect.Effect<ConnectionSetup, RuntimeRefused> => {
  const accepting = declaration.combinations.flatMap(({ execution, offer }) => {
    const setup = execution.selection.connections.find(
      (candidate) => candidate.profile === profile,
    );

    return setup === undefined ? [] : [{ setup, lacking: lackedCredentials(offer, credentials) }];
  });

  const startable = accepting.find(({ lacking }) => lacking.length === 0);

  if (startable !== undefined) return Effect.succeed(startable.setup);

  const [first] = accepting;

  return Effect.fail(
    connectionRefused(
      first === undefined
        ? "connection_profile_unavailable"
        : missingCredentialsRefusal(first.lacking),
    ),
  );
};

/**
 * The setup's own decoding and fingerprint of a connection's input, a promise, since a setup may
 * digest it with the platform's WebCrypto. A refusal names the setup's error.
 */
const validateConnection = (setup: ConnectionSetup, connection: RuntimeConnectionExchange) =>
  Effect.tryPromise({
    try: () => setup.validate(connection.input),
    catch: (error) =>
      connectionRefused(error instanceof Error ? error.message : "invalid_connection_request"),
  });

/**
 * Runtime's own operations, which its entry runs with the combinations it declares
 * (`worker/runtimeHost.ts`): its catalog, the check of a selection's input, the check of a
 * connection, and its health. An operation that needs the providers' keys reads them through
 * `keys`, which Runtime's Worker gives with OpenAI's key read from the Secrets Store. Each argument
 * is decoded here, as Runtime's routes decoded it.
 */
export function runtimeOperations(
  declaration: RuntimeDeclaration,
  keys: Effect.Effect<RuntimeKeys>,
): RuntimeOperations {
  const credentialNames = hostCredentialNames(declaration);
  const credentials = Effect.map(keys, (read) => readRuntimeCredentials(read, credentialNames));

  return {
    listConversationSelections: () =>
      Effect.map(credentials, (read) => selectionCatalog(declaration, read)),
    // The catalog's check of a selection's input, as Runtime applies it at start; no Run starts.
    // A check without its settings, or without a language tag, is refused as Start refuses it.
    checkConversationInput: (input) =>
      Effect.gen(function* () {
        const decoded = decodeConversationInputCheck(input);

        if (Result.isFailure(decoded))
          return yield* new RuntimeRefused({ status: 400, error: decoded.failure });

        const refusal = checkSelectionInput(declaration, decoded.success, yield* credentials);

        return refusal === null ? null : yield* new RuntimeRefused({ status: 400, error: refusal });
      }),
    // The check of a connection before any Run: its profile's setup, then the setup's decoding of
    // its input; no Run starts.
    checkConnection: (request) =>
      Effect.gen(function* () {
        const checked = yield* Effect.try({
          try: () => decodeRuntimeConnectionValidationRequest(request),
          catch: () => connectionRefused("invalid_connection_request"),
        });

        const setup = yield* connectionSetupFor(declaration, checked.profile, yield* credentials);

        return {
          profile: checked.profile,
          ...(yield* validateConnection(setup, checked.connection)),
        };
      }),
    // Whether each combination can start is the catalog's: each part's providers, with whether
    // Runtime holds each one's credential.
    checkHealth: () => Effect.succeed({ ok: true as const, service: runtimeServiceName }),
  };
}

/** A path Runtime serves: a Run's state, its diagnostics, or its media attachment. */
const runPath = /^\/_runtime\/controllers\/([^/]+)(?:\/(diagnostics|attachment))?$/;

const notFound = () => Response.json({ error: "not_found" }, { status: 404 });

/** A refusal over HTTP, as Runtime's routes answered it. */
const refusalResponse = (refused: RuntimeRefused) =>
  Response.json(
    refused.detail === undefined
      ? { error: refused.error }
      : { error: refused.error, message: refused.detail },
    { status: refused.status },
  );

/** A read's answer: its value as JSON, or its refusal. */
const readAnswer = <Value>(read: Effect.Effect<Value, RuntimeRefused | RpcCallError>) =>
  read.pipe(
    Effect.map((value) => Response.json(value)),
    Effect.catchTags({
      RuntimeRefused: (refused) => Effect.succeed(refusalResponse(refused)),
      RpcCallError: () =>
        Effect.succeed(Response.json({ error: "runtime_controller_failed" }, { status: 500 })),
    }),
  );

/** A Run's media attachment upgrade: the application forwards it, RPC cannot carry a socket. */
export type MediaForward = (runId: string, request: Request) => Effect.Effect<Response>;

const forbidden = (error: string) => Response.json({ error }, { status: 403 });

/**
 * A Run's media attachment, with the origins its application allows: an upgrade whose `Origin` is
 * present and not one of them is refused before it reaches the Run, whose own check of its
 * attachment token follows. An upgrade without an `Origin` comes from no browser page, such as the
 * application's own forward of its page's upgrade, and still needs the Run's token.
 */
const attachAllowed =
  (forward: MediaForward, allowedOrigins: readonly string[]): MediaForward =>
  (runId, request) => {
    const origin = request.headers.get("Origin");

    return origin !== null && !allowedOrigins.includes(origin)
      ? Effect.succeed(forbidden("media_attachment_forbidden"))
      : forward(runId, request);
  };

/**
 * Whether a local test tool's read may be answered: its `Host` is loopback, and it carries no
 * `Origin`, which only a browser page sends. The stack's test tools send none.
 */
const localReadAllowed = (request: Request) =>
  request.headers.get("Origin") === null && isLoopbackHostname(new URL(request.url).hostname);

/** What a request for one of Runtime's paths asks of the Run it names. */
type RunRead = "state" | "diagnostics" | "attachment";

/** A request for one of Runtime's paths, by the Run it names and what it asks of it. */
type RunRequest =
  | Readonly<{ kind: "run"; runId: string; read: RunRead }>
  | Readonly<{ kind: "answered"; response: Response }>;

/**
 * Which Run `request` names and what it asks of it, or Runtime's answer at once: `not_found` for a
 * request that is no `GET` of one of the paths `served` names, before its run id is read, and a
 * refusal for a served path whose run id does not decode or is blank.
 */
const runRequest = (request: Request, served: readonly RunRead[]): RunRequest => {
  const url = new URL(request.url);
  const match = request.method === "GET" ? runPath.exec(url.pathname) : null;
  const encoded = match?.[1];
  const read = match?.[2] === "attachment" || match?.[2] === "diagnostics" ? match[2] : "state";

  if (match === null || encoded === undefined || !served.includes(read))
    return { kind: "answered", response: notFound() };
  let runId: string;

  try {
    runId = decodeURIComponent(encoded).trim();
  } catch {
    return {
      kind: "answered",
      response: Response.json({ error: "invalid_runtime_controller_request" }, { status: 400 }),
    };
  }

  if (runId.length === 0)
    return {
      kind: "answered",
      response: Response.json({ error: "missing_run_id" }, { status: 400 }),
    };

  return { kind: "run", runId, read };
};

/**
 * Runtime's HTTP as it is deployed: a Run's media attachment, the only request it answers over
 * HTTP. The application forwards a Run's media WebSocket upgrade over its binding, since RPC cannot
 * carry a socket (`ws-media-v1`), and the upgrade reaches the Run's controller through its
 * `fetch`, which accepts it only with the Run's attachment token. An upgrade whose `Origin` is not
 * one of `allowedOrigins`, its application's, is refused with 403. Any other request answers
 * `not_found`, a Run's state and its diagnostics included, whatever run id they name: this handler
 * holds no way to read them.
 */
export const runtimeMediaHttp =
  (forward: MediaForward, allowedOrigins: readonly string[] = []) =>
  (request: Request): Effect.Effect<Response> => {
    const named = runRequest(request, ["attachment"]);

    return named.kind === "answered"
      ? Effect.succeed(named.response)
      : attachAllowed(forward, allowedOrigins)(named.runId, request);
  };

/**
 * Runtime's HTTP as a local entry runs it: a Run's media attachment, as deployed
 * (`runtimeMediaHttp`), and the local test tools' reads of a Run's state and its diagnostics
 * (`stack/harness.ts`), over the Run's controller's RPC methods. A read whose `Host` is not
 * loopback, or which carries an `Origin`, is refused with 403. Any other request answers
 * `not_found`.
 */
export const localRuntimeHttp =
  (controllers: RunControllers, forward: MediaForward, allowedOrigins: readonly string[] = []) =>
  (request: Request): Effect.Effect<Response> => {
    const named = runRequest(request, ["state", "diagnostics", "attachment"]);

    if (named.kind === "answered") return Effect.succeed(named.response);

    const { runId, read } = named;

    if (read === "attachment") return attachAllowed(forward, allowedOrigins)(runId, request);

    if (!localReadAllowed(request)) return Effect.succeed(forbidden("runtime_read_forbidden"));

    if (read === "diagnostics")
      return readAnswer(
        controllers(runId).readDiagnostics(runId, new URL(request.url).searchParams.get("cursor")),
      );

    return controllers(runId)
      .readState(runId)
      .pipe(
        Effect.filterOrFail(
          (state) => state !== null,
          () => new RuntimeRefused({ status: 404, error: "runtime_controller_not_started" }),
        ),
        readAnswer,
      );
  };

/**
 * Alchemy's namespace of the Run controllers, as Runtime's Worker reaches a Run's: by name, in the
 * whole namespace or in the part a jurisdiction restricts it to.
 */
type RunControllerNamespace<Stub> = Readonly<{
  getByName: (name: string) => Stub;
  jurisdiction: (jurisdiction: RuntimeJurisdiction) => RunControllerNamespace<Stub>;
}>;

/**
 * A Run controller's stub as the media upgrade reaches it: through the object's own `fetch`, which
 * fails as Alchemy's stub fails a request the object did not answer.
 */
type AttachableStub = Readonly<{
  fetch: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, HttpServerError>;
}>;

/**
 * The Runs' controllers by run id, and a Run's media upgrade forwarded to its controller, both
 * through `unrestricted` restricted to `jurisdiction` when one is given: a Run's controller is
 * never looked up anywhere else.
 */
export const runControllersIn = <Stub extends AttachableStub, Client>(
  unrestricted: RunControllerNamespace<Stub>,
  jurisdiction: RuntimeJurisdiction | undefined,
  asClient: (stub: Stub) => Client,
): Readonly<{ controllers: (runId: string) => Client; forward: MediaForward }> => {
  const namespace =
    jurisdiction === undefined ? unrestricted : unrestricted.jurisdiction(jurisdiction);

  const controllers = (runId: string) => asClient(namespace.getByName(runId));

  // The attachment upgrade, through the Run's controller's own `fetch`.
  const forward: MediaForward = (runId, request) =>
    namespace
      .getByName(runId)
      .fetch(HttpServerRequest.fromWeb(request))
      .pipe(
        Effect.map((response) => HttpServerResponse.toWeb(response)),
        Effect.catch(() =>
          Effect.succeed(Response.json({ error: "runtime_controller_failed" }, { status: 500 })),
        ),
      );

  return { controllers, forward };
};
