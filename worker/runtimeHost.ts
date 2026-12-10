// Runtime (#1326), Alchemy-native: Runtime's entry makes its Worker and its Run controller here,
// with the combinations it declares (`worker/runtime.ts`). The classes are
// `worker/runtimeController.ts`.
//
// Each Run controller instance hosts one Run (`worker/runtime-core/host/hostLayer.ts`) and serves its
// operations as typed RPC methods (`worker/runtime-core/host/operations.ts`); its `fetch` serves only
// the browser's media attachment upgrade. The host keeps its own clock and the object's one native
// alarm, through the `alarm` handler, and registers no Alchemy callback.
//
// The Worker serves Lab's RPC methods (`worker/runtimeLabMethods.ts`), which call a Run's
// controller over the typed stubs of its namespace, and over HTTP only the reads the test tools
// make and a Run's media upgrade, which Lab forwards (`localRuntimeReads`). It binds Lab with
// `bindWorker`, and its Run controller delivers to Lab over that binding's typed stub
// (`worker/runtimeLabDelivery.ts`). It reads the provider keys its declared executions name, each
// from the binding the stack gives it (stack/runtime.ts): a Secrets Store secret, read with `get()`
// where a Start or an operation needs it, as OpenAI's key is, or secret text. The Worker's version
// is its version metadata binding, which the entry yields.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Mutable } from "effect/Types";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { runtimeProps } from "../stack/runtime.ts";
import type { RuntimeDeclaration } from "./runtime-core/host/declaration.ts";
import { hostLayer, openHost, type HostLayers } from "./runtime-core/host/hostLayer.ts";
import { hostCredentialNames } from "./runtime-core/host/selections.ts";
import type { HostEnvironment } from "./runtime-core/host/services.ts";
import { Lab } from "./labWorker.ts";
import type { ApplicationCallbacks } from "./runtime/applicationCallbacks.ts";
import type { RuntimeKeys } from "./runtime/types.ts";
import { RunController, Runtime } from "./runtimeController.ts";
import { labCallbacks } from "./runtimeLabDelivery.ts";
import { labRuntimeMethods } from "./runtimeLabMethods.ts";
import { localRuntimeReads, runtimeOperations, type RunControllers } from "./runtimeWorker.ts";
import type { ProviderKeyName } from "./shared/contracts/conversationSelection.ts";
import type { LabMethods } from "./shared/contracts/lab.ts";
import type { RpcClient } from "./shared/contracts/runtime.ts";
import {
  readStoredSecret,
  type SecretsStoreBinding,
  storedSecretText,
} from "./shared/secretsStore.ts";

/**
 * Runtime's environment as the stack binds it: each provider key a Secrets Store binding, as
 * OpenAI's is, or secret text (stack/runtime.ts).
 */
type RuntimeBindings = Readonly<{ [Name in ProviderKeyName]?: SecretsStoreBinding | string }> &
  Readonly<{ PROVIDER_HANGUP_TIMEOUT_MS?: string }>;

/** The applications a Run controller delivers to, over their `bindWorker` stubs. */
type Applications = Readonly<{ lab: RpcClient<LabMethods> }>;

/** The Worker's version, as its version metadata binding gives it within a call. */
type VersionAccessor = Cloudflare.Workers.VersionMetadataAccessor;

/**
 * A provider key as text, as the host and Runtime's operations read it, from its binding: secret
 * text as it is, a Secrets Store secret read with `get()`; missing when the stage binds none. A
 * key that cannot be read is missing, which makes the combinations that need it unavailable.
 */
const readProviderKey = (name: ProviderKeyName, bound: SecretsStoreBinding | string | undefined) =>
  typeof bound === "string"
    ? Effect.succeed(bound)
    : Effect.map(
        readStoredSecret(bound, {
          event: "provider_key_unavailable",
          service: "runtime",
          key: name,
        }),
        storedSecretText,
      );

/** The keys the declared executions name, each as text; a missing one is absent. */
const keysOf = (
  env: RuntimeBindings,
  names: readonly ProviderKeyName[],
): Effect.Effect<RuntimeKeys> =>
  Effect.map(
    Effect.forEach(names, (name) =>
      Effect.map(readProviderKey(name, env[name]), (key) => [name, key] as const),
    ),
    (keys) => Object.fromEntries(keys.filter((entry) => entry[1] !== undefined)),
  );

/**
 * A Web Response, answered as it is: its status, headers and body, and the client end of a
 * WebSocket upgrade, which a copy would lose.
 */
const asIs = (response: Response) =>
  HttpServerResponse.setBody(
    HttpServerResponse.empty({ status: response.status }),
    HttpBody.raw(response),
  );

/** The platform's Request a request was made from (`HttpServerRequest.fromWeb` on workerd). */
const platformRequest = (request: HttpServerRequest.HttpServerRequest) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: on workerd, Alchemy builds every HttpServerRequest from the platform's Request, its source.
  request.source as Request;

/**
 * An application's callbacks, each call run with the Worker's environment, where a `bindWorker`
 * stub finds its binding when it is called. The host runs its deliveries in fibers of its own,
 * which do not carry the call's services.
 */
const withEnvironment = (
  callbacks: ApplicationCallbacks,
  env: Cloudflare.Workers.WorkerEnvironment["Service"],
): ApplicationCallbacks => {
  const provided = <A, E>(call: Effect.Effect<A, E>) =>
    Effect.provideService(call, Cloudflare.Workers.WorkerEnvironment, env);

  return {
    confirmRun: (runId) => provided(callbacks.confirmRun(runId)),
    reportReadiness: (callback) => provided(callbacks.reportReadiness(callback)),
    recordTranscript: (callback) => provided(callbacks.recordTranscript(callback)),
    completeRun: (result) => provided(callbacks.completeRun(result)),
  };
};

/** The Worker's version, read in the instance's runtime context; none outside one. */
const versionOf = (version: VersionAccessor) =>
  Effect.flatMap(Effect.serviceOption(RuntimeContext), (runtime) =>
    Option.isNone(runtime)
      ? Effect.succeed(undefined)
      : Effect.provideService(version, RuntimeContext, runtime.value),
  );

/**
 * A Run controller's stub as it answers. Alchemy declares each method as the object declares it,
 * but its stub fails a call the object never answered with `RpcCallError`, and a stream the
 * object returns arrives as an Effect Stream (`makeRpcStub`): `RpcClient` types both.
 */
const asRpcClient = <Stub extends object>(stub: Stub): ReturnType<RunControllers> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: the stub is Alchemy's stub of the Run controller, whose methods `RunControllerMethods` declares; `RpcClient` adds what the stub does to each.
  stub as ReturnType<RunControllers>;

/** What only some instances' hosts are given: a hangup setting and the Worker's version. */
type InstanceSettings = Mutable<
  Partial<Pick<HostEnvironment, "PROVIDER_HANGUP_TIMEOUT_MS" | "VERSION_METADATA">>
>;

/** One instance's host, from the object's state and Runtime's environment. */
const instanceHost = (
  state: Cloudflare.DurableObjectState["Service"],
  workerEnvironment: Cloudflare.Workers.WorkerEnvironment["Service"],
  declaration: RuntimeDeclaration,
  applications: Applications,
  version: VersionAccessor,
  layers: HostLayers | undefined,
) =>
  Effect.gen(function* () {
    // SAFETY: the stack binds Runtime these keys and settings (stack/runtime.ts); each is
    // optional, and a missing one is read as unset.
    const env = workerEnvironment as RuntimeBindings;

    const hangupTimeout = env.PROVIDER_HANGUP_TIMEOUT_MS;
    const versionMetadata = yield* versionOf(version);

    // What only some instances have: a hangup setting and the Worker's version.
    const present: InstanceSettings = {};

    if (hangupTimeout !== undefined) present.PROVIDER_HANGUP_TIMEOUT_MS = hangupTimeout;

    if (versionMetadata !== undefined) present.VERSION_METADATA = versionMetadata;

    const environment: HostEnvironment = {
      ...(yield* keysOf(env, hostCredentialNames(declaration))),
      ...present,
      LAB_CALLBACK_WORKER: withEnvironment(labCallbacks(applications.lab), workerEnvironment),
    };

    const host = yield* openHost(hostLayer(state.raw, environment, declaration, layers));

    return {
      ...host.methods,
      fetch: Effect.map(
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
          host.attach(platformRequest(request)),
        ),
        asIs,
      ),
      alarm: () => host.wake,
    };
  });

/**
 * The Run controller of Runtime's entry, hosting the combinations it declares and delivering to
 * `applications`. Each instance opens its host as it starts, inside the object's concurrency
 * gate: a Run found in storage restarts before any call or alarm reaches it (D21).
 */
const runController = (
  declaration: RuntimeDeclaration,
  applications: Applications,
  version: VersionAccessor,
  layers: HostLayers | undefined,
) =>
  RunController.make(
    Effect.map(
      Effect.all([Cloudflare.DurableObjectState, Cloudflare.Workers.WorkerEnvironment]),
      ([state, env]) => instanceHost(state, env, declaration, applications, version, layers),
    ),
  );

/**
 * What the entry makes: Lab's binding, the version metadata binding, the Run controller
 * delivering to Lab, and the Runs' controllers by run id.
 */
const runtimeParts = (declaration: RuntimeDeclaration, layers: HostLayers | undefined) =>
  Effect.gen(function* () {
    const lab: RpcClient<LabMethods> = yield* Cloudflare.Workers.bindWorker(Lab);

    const version = yield* Cloudflare.Workers.VersionMetadata("VERSION_METADATA");

    // The Runs' controllers, in the namespace whose class this Worker exports with the stubs it
    // delivers over.
    const { controllers, forward } = yield* Effect.provide(
      Effect.gen(function* () {
        const namespace = yield* RunController;

        const byRun: RunControllers = (runId) => asRpcClient(namespace.getByName(runId));

        // The attachment upgrade, through the Run's controller's own `fetch`.
        const upgrade = (runId: string, request: Request) =>
          namespace
            .getByName(runId)
            .fetch(HttpServerRequest.fromWeb(request))
            .pipe(
              Effect.map((response) => HttpServerResponse.toWeb(response)),
              Effect.catch(() =>
                Effect.succeed(
                  Response.json({ error: "runtime_controller_failed" }, { status: 500 }),
                ),
              ),
            );

        return { controllers: byRun, forward: upgrade };
      }),
      runController(declaration, { lab }, version, layers),
    );

    const env: RuntimeBindings = yield* Cloudflare.Workers.WorkerEnvironment;

    const operations = runtimeOperations(
      declaration,
      Effect.suspend(() => keysOf(env, hostCredentialNames(declaration))),
    );

    return { controllers, operations, forward };
  }).pipe(Effect.provide(Cloudflare.Workers.VersionMetadataBinding));

/**
 * Runtime's HTTP: a Run's state, its diagnostics and its media upgrade (`localRuntimeReads`);
 * `not_found` for any other request.
 */
const localReads = (parts: Effect.Success<ReturnType<typeof runtimeParts>>) => {
  const read = localRuntimeReads(parts.controllers, parts.forward);

  return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
    Effect.map(read(platformRequest(request)), asIs),
  );
};

/**
 * Runtime, from the entry module `main`, serving the combinations it declares: Lab's methods, and
 * over HTTP only a Run's state, its diagnostics and its media upgrade. It binds Lab, which binds it
 * back, and its Run controller delivers to Lab over Lab's methods.
 */
export const localRuntimeEntry = (
  main: string,
  declaration: RuntimeDeclaration,
  layers?: HostLayers,
) =>
  Runtime.make(
    runtimeProps(main),
    Effect.map(runtimeParts(declaration, layers), (parts) => ({
      ...labRuntimeMethods(parts.controllers, parts.operations),
      fetch: localReads(parts),
    })),
  );
