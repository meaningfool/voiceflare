// Runtime (#1326), Alchemy-native: the factory every Runtime entry makes its Worker and its Run
// controller with, given what the entry wires (`runtimeEntry`): the combinations it declares, the
// one application Worker it serves (1:1), its Worker's props (`runtimeWorkerProps`), an optional
// jurisdiction for its Run controllers, how long each keeps a settled Run (`purgeTtlMs`), optional
// host Layers, and whether it answers a Run's state and diagnostics over HTTP. VoiceFlare's entries are `worker/runtime.ts`, the standalone Runtime
// a deploy runs, and `worker/runtime.dev.ts`, the local one `alchemy dev` runs with Lab; an
// application's own stack makes its Runtime with the same two exports. The classes are
// `worker/runtimeController.ts`.
//
// Each Run controller instance hosts one Run (`worker/runtime-core/host/hostLayer.ts`) and serves its
// operations as typed RPC methods (`worker/runtime-core/host/operations.ts`); its `fetch` serves only
// the browser's media attachment upgrade. The host keeps its own clock and the object's one native
// alarm, through the `alarm` handler, and registers no Alchemy callback.
//
// The Worker serves its application's RPC methods (`worker/runtimeRunMethods.ts`), which call a
// Run's controller over the typed stubs of its namespace, and over HTTP a Run's media upgrade,
// which the application forwards, and, where the entry exposes them, the test tools' reads
// (`worker/runtimeWorker.ts`). It binds its application with `bindWorker`, and its Run controller
// delivers to it over that binding's typed stub (`worker/runtimeApplicationDelivery.ts`). It reads
// the provider keys its declared executions name, each from the binding its props give it: a
// Secrets Store secret, read with `get()` where a Start or an operation needs it, or secret text.
// The Worker's version is its version metadata binding, which the entry yields.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { Mutable } from "effect/Types";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { Rpc } from "alchemy/Rpc";
import type { RuntimeDeclaration } from "./runtime-core/host/declaration.ts";
import {
  entryLayers,
  hostLayer,
  openHost,
  type HostLayers,
} from "./runtime-core/host/hostLayer.ts";
import { hostCredentialNames } from "./runtime-core/host/selections.ts";
import type { HostEnvironment } from "./runtime-core/host/services.ts";
import type { ApplicationCallbacks } from "./runtime/applicationCallbacks.ts";
import type { RuntimeKeys } from "./runtime/types.ts";
import { deliveryCallbacks } from "./runtimeApplicationDelivery.ts";
import { RunController, Runtime } from "./runtimeController.ts";
import { applicationRuntimeMethods } from "./runtimeRunMethods.ts";
import {
  localRuntimeHttp,
  runControllersIn,
  runtimeMediaHttp,
  runtimeOperations,
  type MediaForward,
  type RunControllers,
  type RuntimeJurisdiction,
} from "./runtimeWorker.ts";
import type { ApplicationMethods } from "./shared/contracts/application.ts";
import type { ProviderKeyName } from "./shared/contracts/conversationSelection.ts";
import type { RpcClient } from "./shared/contracts/runtime.ts";
import { readStoredSecret, type SecretsStoreBinding } from "./shared/secretsStore.ts";

/**
 * Runtime's environment as its props bind it: each provider key a Secrets Store binding or secret
 * text, and an optional hang-up setting.
 */
type RuntimeBindings = Readonly<{ [Name in ProviderKeyName]?: SecretsStoreBinding | string }> &
  Readonly<{ PROVIDER_HANGUP_TIMEOUT_MS?: string }>;

/**
 * The application Worker a Runtime serves (1:1): an Alchemy Worker class whose RPC methods are
 * `ApplicationMethods`, which Runtime binds with `bindWorker`.
 */
type ApplicationWorker<Requirements> = Effect.Effect<
  Cloudflare.Workers.Worker & Rpc<ApplicationMethods>,
  never,
  Requirements
>;

/** Runtime's Worker props, as `Runtime.make` takes them, with what they require. */
type RuntimeProps<Requirements> = Parameters<typeof Runtime.make<Requirements>>[0];

/** What a Runtime entry wires: everything Runtime's factory takes from it. */
export type RuntimeEntryOptions<ApplicationRequirements, PropsRequirements> = Readonly<{
  /** The combinations the Runtime declares. */
  declaration: RuntimeDeclaration;
  /**
   * The one application Worker it serves and delivers to. Without one, Runtime has nowhere to
   * deliver: its host refuses every Start (`runtime_delivery_unconfigured`).
   */
  application?: ApplicationWorker<ApplicationRequirements>;
  /** Its Worker's props: its name, entry module, bindings and build (`runtimeWorkerProps`). */
  props: RuntimeProps<PropsRequirements>;
  /**
   * Where its Run controllers' objects are created and stored, such as `eu`; anywhere when unset.
   * Every lookup of a Run's controller goes through the namespace restricted to it: Runtime's
   * methods and a Run's media upgrade alike. Given as configuration, it is read as the Worker
   * starts, where Alchemy binds what its plan read (`worker/runtime.ts`). Local workerd does not
   * implement jurisdictions, so `alchemy dev` runs them unrestricted.
   */
  jurisdiction?:
    | RuntimeJurisdiction
    | Effect.Effect<RuntimeJurisdiction | undefined, Config.ConfigError>;
  /**
   * The host's Layers it replaces, such as a local build's log in each Run's storage, or an
   * application's own sink for what its Runs record (`HostLayers.diagnosticLog`), in place of Workers
   * Logs.
   */
  layers?: HostLayers;
  /**
   * How long a Run controller's object keeps what it stored, its transcript included, once it has
   * nothing left to do, in milliseconds: from its Run's delivery, its Start's refusal or its fence.
   * Everything it stored is then deleted, and only the application's `confirmRun` still guards
   * against a late Start of the same run id. A whole number from 60,000 (a minute) to
   * 31,536,000,000 (365 days), or null to keep everything for good; any other value throws here.
   * It takes the place of `layers.retention`, `null` included; unset, that one's, or 7 days
   * (`entryLayers`). An object already scheduled keeps its schedule, unless a fence stored then puts
   * it off to the fence's own TTL.
   */
  purgeTtlMs?: number | null;
  /**
   * Whether it answers a Run's state and its diagnostics over HTTP, for local test tools
   * (`localRuntimeHttp`). A deployed Runtime does not: it answers only a Run's media upgrade
   * (`runtimeMediaHttp`).
   */
  localReads?: boolean;
  /**
   * The origins of its application's pages, whose browsers may attach a Run's media at Runtime's
   * own URL, from the application's configuration. An attachment whose `Origin` is not one of
   * them is refused with 403; none is allowed when unset. An application that forwards its page's
   * upgrade itself checks the page's origin and forwards it without one.
   */
  allowedOrigins?: readonly string[];
}>;

/** Runtime's compatibility: today's flags, on the new module registry (#1341). */
const compatibility = {
  date: "2026-06-05",
  flags: ["nodejs_compat", "enable_request_signal", "new_module_registry"],
};

/** Workers Logs, with every invocation, where each Run's records go (`host/diagnosticLog.ts`). */
const observability = {
  enabled: true,
  headSamplingRate: 1,
  logs: { enabled: true, headSamplingRate: 1, persist: true, invocationLogs: true },
  traces: { enabled: false },
};

/** What a Runtime Worker's props name: its script name, its entry module and its bindings. */
export type RuntimeWorkerPropsOptions<Env> = Readonly<{
  /** Its script name. */
  name: string;
  /** Its entry module: the entry's own `import.meta.url`. */
  main: string;
  /**
   * Its bindings: each provider key its declared executions read, as a Secrets Store secret or
   * secret text, and an optional `PROVIDER_HANGUP_TIMEOUT_MS`.
   */
  env: Env;
}>;

/**
 * A Runtime Worker's props, for the entry `runtimeEntry` makes: Runtime's compatibility, Workers
 * Logs, no `workers.dev` route, since its application reaches it over a service binding, and the
 * bindings the entry gives. No build constant: a local stage adds its own
 * (`stack/runtime.ts`).
 */
export const runtimeWorkerProps = <Env>({ name, main, env }: RuntimeWorkerPropsOptions<Env>) => ({
  name,
  main,
  compatibility,
  observability,
  workersDev: false,
  env,
});

/** The Worker's version, as its version metadata binding gives it within a call. */
type VersionAccessor = Cloudflare.Workers.VersionMetadataAccessor;

/**
 * A provider key as the host and Runtime's operations read it, from its binding, `Redacted` so
 * that nothing prints it: secret text as it is, a Secrets Store secret read with `get()`; missing
 * when the stage binds none. A key that cannot be read is missing, which makes the combinations
 * that need it unavailable.
 */
const readProviderKey = (name: ProviderKeyName, bound: SecretsStoreBinding | string | undefined) =>
  typeof bound === "string"
    ? Effect.succeed(Redacted.make(bound))
    : Effect.map(
        readStoredSecret(bound, {
          event: "provider_key_unavailable",
          service: "runtime",
          key: name,
        }),
        Option.getOrUndefined,
      );

/** The keys the declared executions name, each `Redacted`; a missing one is absent. */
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
 * The application's callbacks, each call run with the Worker's environment, where a `bindWorker`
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
  application: RpcClient<ApplicationMethods> | undefined,
  version: VersionAccessor,
  layers: HostLayers | undefined,
) =>
  Effect.gen(function* () {
    // SAFETY: the entry's props bind Runtime these keys and settings; each is optional, and a
    // missing one is read as unset.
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
      // Without an application, the host has nowhere to deliver (worker/runtimeHostDelivery.ts).
      ...(application === undefined
        ? {}
        : {
            APPLICATION_CALLBACKS: withEnvironment(
              deliveryCallbacks(application),
              workerEnvironment,
            ),
          }),
    };

    const host = yield* openHost(state.raw, hostLayer(state.raw, environment, declaration, layers));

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
 * `application`. Each instance opens its host as it starts, inside the object's concurrency
 * gate: a Run found in storage restarts before any call or alarm reaches it.
 */
const runController = (
  declaration: RuntimeDeclaration,
  application: RpcClient<ApplicationMethods> | undefined,
  version: VersionAccessor,
  layers: HostLayers | undefined,
) =>
  RunController.make(
    Effect.map(
      Effect.all([Cloudflare.DurableObjectState, Cloudflare.Workers.WorkerEnvironment]),
      ([state, env]) => instanceHost(state, env, declaration, application, version, layers),
    ),
  );

/** The entry's jurisdiction, read from its configuration as the Worker starts when given so. */
const jurisdictionOf = (jurisdiction: RuntimeEntryOptions<never, never>["jurisdiction"]) =>
  jurisdiction === undefined || typeof jurisdiction === "string"
    ? Effect.succeed(jurisdiction)
    : jurisdiction;

/**
 * What the entry makes: the application's binding, when it has one, the version metadata binding,
 * the Run controller delivering to the application, and the Runs' controllers by run id, in the
 * entry's jurisdiction when it names one.
 */
const runtimeParts = <ApplicationRequirements>(
  declaration: RuntimeDeclaration,
  applicationWorker: ApplicationWorker<ApplicationRequirements> | undefined,
  jurisdiction: RuntimeEntryOptions<ApplicationRequirements, never>["jurisdiction"],
  layers: HostLayers | undefined,
) =>
  Effect.gen(function* () {
    const application: RpcClient<ApplicationMethods> | undefined =
      applicationWorker === undefined
        ? undefined
        : yield* Cloudflare.Workers.bindWorker(applicationWorker);

    const version = yield* Cloudflare.Workers.VersionMetadata("VERSION_METADATA");
    const restrictedTo = yield* jurisdictionOf(jurisdiction);

    // The Runs' controllers, in the namespace whose class this Worker exports with the stubs it
    // delivers over.
    const { controllers, forward } = yield* Effect.provide(
      Effect.gen(function* () {
        return runControllersIn(yield* RunController, restrictedTo, asRpcClient);
      }),
      runController(declaration, application, version, layers),
    );

    const env: RuntimeBindings = yield* Cloudflare.Workers.WorkerEnvironment;

    const operations = runtimeOperations(
      declaration,
      Effect.suspend(() => keysOf(env, hostCredentialNames(declaration))),
    );

    return { controllers, operations, forward };
  }).pipe(Effect.provide(Cloudflare.Workers.VersionMetadataBinding));

/**
 * Runtime's HTTP: a Run's media upgrade (`runtimeMediaHttp`), from `allowedOrigins` or from no
 * page, and, when `localReads` exposes them, a Run's state and its diagnostics
 * (`localRuntimeHttp`); `not_found` for any other request.
 */
const http = (
  parts: Readonly<{ controllers: RunControllers; forward: MediaForward }>,
  localReads: boolean,
  allowedOrigins: readonly string[],
) => {
  const serve = localReads
    ? localRuntimeHttp(parts.controllers, parts.forward, allowedOrigins)
    : runtimeMediaHttp(parts.forward, allowedOrigins);

  return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
    Effect.map(serve(platformRequest(request)), asIs),
  );
};

/**
 * A Runtime, from what its entry wires (`RuntimeEntryOptions`), serving the combinations it
 * declares: its application's methods, and over HTTP a Run's media upgrade and, when the entry
 * exposes them, a Run's state and diagnostics. It binds its application, which binds it back, and
 * its Run controller delivers to that application over its methods. An application's own stack
 * makes its standalone Runtime with this, its own declaration, application Worker and
 * jurisdiction, and props from `runtimeWorkerProps`.
 */
export const runtimeEntry = <ApplicationRequirements = never, PropsRequirements = never>({
  declaration,
  application,
  props,
  jurisdiction,
  layers,
  purgeTtlMs,
  localReads = false,
  allowedOrigins = [],
}: RuntimeEntryOptions<ApplicationRequirements, PropsRequirements>) => {
  const hostLayers = entryLayers(layers, purgeTtlMs);

  return Runtime.make(
    props,
    Effect.map(runtimeParts(declaration, application, jurisdiction, hostLayers), (parts) => ({
      ...applicationRuntimeMethods(parts.controllers, parts.operations),
      fetch: http(parts, localReads, allowedOrigins),
    })),
  );
};
