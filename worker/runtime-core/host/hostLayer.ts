/**
 * The host's Layer and the object it opens: one Run's host, built from the Durable Object's state
 * and environment, serving the combinations a Runtime's entry declares. It holds no Durable Object
 * class, so the stack's plan, which imports Runtime's modules in Node, can load it: the class is
 * Runtime's Alchemy Effect Durable Object (`worker/runtimeHost.ts`), and tests host the
 * same Layer in a plain one (`worker/runtime/testing/platformHost.ts`).
 *
 * Waking with a Run in storage is a restart, which the Run handles before any entry runs, unless
 * the object woke expired: its storage is then deleted before anything reads it (`alarm.ts`). The
 * host keeps its own clock and the object's one native alarm, and registers no Alchemy callback.
 * Its clock is the one it was opened on: Effect's own in production, and the clock a test opens it
 * on (`worker/runtime/testing/platformHost.ts`).
 *
 * Piece: host
 * Implements: none
 * I/O: the Durable Object's RPC methods, its media upgrade, its alarm and its storage's deletion.
 */
import { Clock, Context, Effect, Exit, Layer, Scope } from "effect";
import { purgeDueStorage, RunAlarm } from "./alarm.ts";
import { HostBackground } from "./background.ts";
import { HostExecutions, type RuntimeDeclaration } from "./declaration.ts";
import { RunDiagnosticLog, RunDiagnosticReader } from "./diagnosticLog.ts";
import { HostedRuns } from "./hostedRun.ts";
import { HostRun } from "./hostRun.ts";
import { attachment, hostOperations, type RunControllerMethods } from "./operations.ts";
import {
  HostCatalog,
  HostCredentials,
  HostDelivery,
  HostGate,
  HostPlatform,
  HostRetention,
  type HostEnvironment,
  type HostState,
} from "./services.ts";
import { hostCredentialNames } from "./selections.ts";
import { RunStore } from "./store.ts";

/**
 * The Layers a Runtime's entry or a test may replace; each other one is production's. Only a
 * local build replaces the Gate (`gate.ts`), an entry the retention (`purgeTtlMs` in
 * `worker/runtimeHost.ts`) and the diagnostic log, and only a test the others. An execution's own
 * services, such as its drivers, come with the execution the entry declares (`declaration.ts`).
 */
export type HostLayers = Partial<
  Readonly<{
    store: Layer.Layer<RunStore, never, HostPlatform>;
    /**
     * Where the Run's diagnostic records go: Workers Logs in production. `RunDiagnosticLog.readable`
     * keeps them in the object's storage and gives the local diagnostics read its reader. An entry
     * may give a sink of its own, which is handed every record, of either visibility, and told as
     * the Run settles (`DiagnosticLogService`), and may ship them in the host's background work.
     */
    diagnosticLog: Layer.Layer<RunDiagnosticLog, never, HostPlatform | HostBackground>;
    delivery: Layer.Layer<HostDelivery, never, HostPlatform>;
    catalog: Layer.Layer<HostCatalog>;
    gate: Layer.Layer<HostGate>;
    /** How long a settled object keeps its storage: 7 days in production. */
    retention: Layer.Layer<HostRetention>;
  }>
>;

/**
 * What the local Runtime hosts in place of production's (`worker/runtime.local.ts`): the Run's log
 * in the object's storage, every record in it, with the reader the local diagnostics read reads, and
 * no purge, so that a developer's Runs stay until they delete them. The standalone Runtime a deploy
 * runs (`worker/runtime.ts`) sends its records to Workers Logs, stores none, and answers no
 * diagnostics read over HTTP.
 */
export const localHostLayers: HostLayers = {
  diagnosticLog: RunDiagnosticLog.readable,
  retention: HostRetention.disabled,
};

/**
 * The Layers a Runtime's entry hosts (`runtimeEntry` in `worker/runtimeHost.ts`): `layers`, with the
 * retention `purgeTtlMs` names in place of theirs, `null` included, so that a TTL turns the purge on
 * over a local build's Layers, which purge nothing, and `null` turns it off over a TTL of theirs;
 * unset, theirs, or production's 7 days. Throws at once on a TTL `HostRetention.withTtl` refuses.
 */
export function entryLayers(
  layers: HostLayers | undefined,
  purgeTtlMs: number | null | undefined,
): HostLayers | undefined {
  return purgeTtlMs === undefined
    ? layers
    : { ...layers, retention: HostRetention.withTtl(purgeTtlMs) };
}

/**
 * The host's Layer, from the Durable Object's state and environment, serving the combinations the
 * Runtime's entry declares on the executions it plugs in (`declaration.ts`), with the provider
 * credentials those executions name, and each execution's own services, which its part builds.
 */
export function hostLayer(
  ctx: HostState,
  env: HostEnvironment,
  declaration: RuntimeDeclaration,
  layers: HostLayers = {},
): Layer.Layer<HostRun> {
  const platform = Layer.succeed(HostPlatform, { ctx, env });

  const services = Layer.mergeAll(
    RunAlarm.layer,
    layers.delivery ?? HostDelivery.layer,
    HostCredentials.reading(hostCredentialNames(declaration)),
  ).pipe(
    Layer.provideMerge(layers.store ?? RunStore.layer),
    Layer.provideMerge(layers.diagnosticLog ?? RunDiagnosticLog.workersLogs()),
    Layer.provideMerge(HostBackground.layer),
    Layer.provideMerge(platform),
  );

  // The host's services stay in its context, so the diagnostics read finds the log's reader where
  // the entry hosts one (`operations.ts`).
  return HostRun.layer.pipe(
    Layer.provide(HostedRuns.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        services,
        Layer.succeed(HostExecutions, declaration.executions),
        layers.catalog ?? HostCatalog.offering(declaration.offers),
        layers.gate ?? HostGate.none,
        layers.retention ?? HostRetention.default,
      ),
    ),
  );
}

/** An open host: the object's RPC methods, its media upgrade and its alarm, each one Effect. */
export type OpenHost = Readonly<{
  /** The operations on the object's Run, as its typed RPC methods. */
  methods: RunControllerMethods;
  /** Answers the browser's media attachment upgrade, the object's only request, never failing. */
  attach(request: Request): Effect.Effect<Response>;
  /** The object's alarm: the Run's clock, and the purge of its storage. */
  wake: Effect.Effect<void>;
}>;

/**
 * Opens the host of one Durable Object instance, from its state and its Layer (`hostLayer`): deletes
 * its storage if its purge is due, builds its Layer in a scope of the instance's own, then restarts
 * a Run found in storage, which comes first. The object runs it before any call or alarm reaches it.
 *
 * The purge comes before the Layer is built, so that every service starts on an empty storage and
 * no expired Run is restored. When the deletion failed, no Run is restored either: the host answers
 * for none until the alarm deletes it (`hostRun.ts`).
 *
 * The scope lives as long as the instance: workerd tells an object nothing when it drops it, and
 * the instance's state goes with its memory. An open that fails, building or restarting, closes
 * the scope with its failure, so a half-built host leaves nothing behind.
 *
 * The restart runs synchronously, as the plain class's constructor ran it: the work it forks, such
 * as an Ending's writes, goes as far as it can before the object takes its first call.
 *
 * The host keeps the clock it was opened on: its services, its restart, every operation, the
 * upgrade and the alarm read the time from it, and so does the work each forks, whoever calls them.
 */
export const openHost = (ctx: HostState, layer: Layer.Layer<HostRun>): Effect.Effect<OpenHost> =>
  Effect.gen(function* () {
    const purge = yield* purgeDueStorage(ctx, yield* Clock.currentTimeMillis);
    const scope = yield* Scope.make();

    return yield* Effect.gen(function* () {
      const context = yield* Layer.buildWithScope(layer, scope);
      const run = Context.get(context, HostRun);
      const services = yield* Effect.context<never>();
      const clock = yield* Effect.clockWith(Effect.succeed);
      const onClock = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.provideService(effect, Clock.Clock, clock);

      if (purge.status === "retry_scheduled") run.keepPurging(purge.retryAt, purge.armed);
      else yield* Effect.sync(() => Effect.runSyncWith(services)(run.restore));
      const methods = hostOperations(run, Context.getOption(context, RunDiagnosticReader));

      return {
        methods: {
          startRun: (start) => onClock(methods.startRun(start)),
          continueConnection: (runId, connection) =>
            onClock(methods.continueConnection(runId, connection)),
          stopRun: (runId, stop) => onClock(methods.stopRun(runId, stop)),
          reportPresence: (runId, mediaPresent) =>
            onClock(methods.reportPresence(runId, mediaPresent)),
          reportMediaReady: (runId) => onClock(methods.reportMediaReady(runId)),
          stopFailedStart: (runId) => onClock(methods.stopFailedStart(runId)),
          resolveStartAcceptance: (runId) => onClock(methods.resolveStartAcceptance(runId)),
          openRunEvents: (runId, query) => onClock(methods.openRunEvents(runId, query)),
          readState: (runId) => onClock(methods.readState(runId)),
          readDiagnostics: (runId, cursor) => onClock(methods.readDiagnostics(runId, cursor)),
        },
        attach: (request) => onClock(attachment(run, request)),
        wake: onClock(run.wake),
      } satisfies OpenHost;
    }).pipe(
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit))),
    );
  });
