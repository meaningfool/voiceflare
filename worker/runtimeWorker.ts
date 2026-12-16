import type { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Effect, Result } from "effect";
import type { RuntimeDeclaration } from "./runtime-core/host/declaration.ts";
import type { RunControllerMethods } from "./runtime-core/host/operations.ts";
import {
  checkSelectionInput,
  hostCredentialNames,
  selectionCatalog,
} from "./runtime-core/host/selections.ts";
import { decodeConversationInputCheck } from "./shared/contracts/conversationSelection.ts";
import {
  RuntimeRefused,
  type ApplicationRuntimeMethods,
  type RpcClient,
} from "./shared/contracts/runtime.ts";
import { readRuntimeCredentials, type RuntimeKeys } from "./runtime/types.ts";

const runtimeServiceName = "runtime";

/** A Run's controller, by run id, as Runtime's Worker calls it over its typed RPC stub. */
export type RunControllers = (runId: string) => RpcClient<RunControllerMethods>;

/** Runtime's operations that reach no Run: they answer from the combinations it declares. */
export type RuntimeOperations = Pick<
  ApplicationRuntimeMethods,
  "checkHealth" | "listConversationSelections" | "checkConversationInput"
>;

/**
 * Runtime's own operations, which its entry runs with the combinations it declares
 * (`worker/runtime.ts`): its catalog, the check of a selection's input, and its health. An
 * operation that needs the providers' keys reads them through `keys`, which Runtime's Worker gives
 * with OpenAI's key read from the Secrets Store. Each argument is decoded here, as Runtime's
 * routes decoded it.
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

/**
 * Runtime's HTTP: a Run's media attachment and, where `reads` exposes them, a Run's state and its
 * diagnostics, the only requests Runtime answers over HTTP. The application forwards a Run's media
 * WebSocket upgrade over its binding, since RPC cannot carry a socket, and a local entry's test
 * tools read a Run's state and diagnostics (`stack/harness.ts`). Each reaches the Run's
 * controller: the reads over its RPC methods, the upgrade through its `fetch`. Any other request,
 * and a read the entry does not expose, answers `not_found`.
 */
export const runtimeHttp =
  (
    controllers: RunControllers,
    forward: (runId: string, request: Request) => Effect.Effect<Response>,
    { reads }: Readonly<{ reads: boolean }>,
  ) =>
  (request: Request): Effect.Effect<Response> => {
    const url = new URL(request.url);
    const match = request.method === "GET" ? runPath.exec(url.pathname) : null;
    const encoded = match?.[1];

    if (match === null || encoded === undefined) return Effect.sync(notFound);
    let runId: string;

    try {
      runId = decodeURIComponent(encoded).trim();
    } catch {
      return Effect.succeed(
        Response.json({ error: "invalid_runtime_controller_request" }, { status: 400 }),
      );
    }

    if (runId.length === 0)
      return Effect.succeed(Response.json({ error: "missing_run_id" }, { status: 400 }));

    const read = match[2];

    if (read === "attachment") return forward(runId, request);

    if (!reads) return Effect.sync(notFound);

    if (read === "diagnostics")
      return readAnswer(controllers(runId).readDiagnostics(runId, url.searchParams.get("cursor")));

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
