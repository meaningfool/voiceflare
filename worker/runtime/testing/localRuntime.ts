// A local Runtime outside the stack, for the Node tests and the test compositions: Runtime's
// real methods for Lab (worker/runtimeLabMethods.ts) and its own operations
// (worker/runtimeWorker.ts), with the combinations a test declares, over the typed stubs of the Run
// controllers its environment binds, as Runtime's entry makes them (worker/runtimeHost.ts). Its
// fixtures reach it over Runtime's former routes (./runtimeRoutes.ts), which also read a Run's
// Start acceptance from its controller. Without a Run controller binding, as in a Node test, each
// operation on a Run is refused as unavailable.
import { makeRpcStub } from "@alchemy.run/cloudflare/Bridge";
import { Effect } from "effect";
import type { RuntimeDeclaration } from "../../runtime-core/host/declaration.ts";
import type { RunControllerMethods } from "../../runtime-core/host/operations.ts";
import { labRuntimeMethods } from "../../runtimeLabMethods.ts";
import { localRuntimeReads, runtimeOperations, type RunControllers } from "../../runtimeWorker.ts";
import { RuntimeRefused, type RpcClient } from "../../shared/contracts/runtime.ts";
import type { RuntimeKeys } from "../types.ts";
import { runtimeRoutes, type LocalRuntimeMethods } from "./runtimeRoutes.ts";

/** A local Runtime's environment: the providers' keys as text, and its Run controllers. */
export type LocalRuntimeEnvironment = RuntimeKeys &
  Readonly<{ INTERVIEW_RUNTIME_CONTROLLER?: DurableObjectNamespace }>;

const controllerUnavailable = () =>
  Effect.fail(new RuntimeRefused({ status: 503, error: "runtime_controller_unavailable" }));

/** A Run's controller where none is bound: every operation refused as unavailable. */
const unavailableController: RpcClient<RunControllerMethods> = {
  startRun: () =>
    Effect.fail(
      new RuntimeRefused({
        status: 503,
        error: "runtime_controller_unavailable",
        acceptance: "not_accepted",
      }),
    ),
  continueConnection: controllerUnavailable,
  stopRun: controllerUnavailable,
  reportPresence: controllerUnavailable,
  reportMediaReady: controllerUnavailable,
  stopFailedStart: controllerUnavailable,
  resolveStartAcceptance: controllerUnavailable,
  openRunEvents: controllerUnavailable,
  readState: controllerUnavailable,
  readDiagnostics: controllerUnavailable,
};

/** A local Runtime serving `declaration` with `env`: its methods, and its former routes. */
export function localRuntime(declaration: RuntimeDeclaration, env: LocalRuntimeEnvironment) {
  const namespace = env.INTERVIEW_RUNTIME_CONTROLLER;

  const controllers: RunControllers = (runId) =>
    namespace === undefined
      ? unavailableController
      : makeRpcStub<RpcClient<RunControllerMethods>>(namespace.getByName(runId), {
          errors: [RuntimeRefused],
        });

  const operations = runtimeOperations(declaration, Effect.succeed(env));

  const methods: LocalRuntimeMethods = {
    ...labRuntimeMethods(controllers, operations),
    // A Run's Start acceptance, read from its controller for the routes' fixtures; a call the
    // controller did not answer is refused as Runtime's own failure.
    resolveStartAcceptance: (runId) =>
      Effect.catchTag(controllers(runId).resolveStartAcceptance(runId), "RpcCallError", (failed) =>
        Effect.fail(
          new RuntimeRefused({
            status: 500,
            error: "runtime_controller_failed",
            detail: failed.cause instanceof Error ? failed.cause.message : String(failed.cause),
          }),
        ),
      ),
  };

  // The media upgrade, through the Run's controller's own `fetch`.
  const forward = (runId: string, request: Request) =>
    namespace === undefined
      ? Effect.succeed(Response.json({ error: "runtime_controller_unavailable" }, { status: 503 }))
      : Effect.promise(() => namespace.getByName(runId).fetch(request));

  return { methods, fetch: runtimeRoutes(methods, localRuntimeReads(controllers, forward)) };
}

/** A local Runtime for a Node test: its former routes, with the environment each request gives. */
export function localRuntimeHarness(declaration: RuntimeDeclaration) {
  return {
    fetch: (request: Request, env: LocalRuntimeEnvironment = {}): Promise<Response> =>
      localRuntime(declaration, env).fetch(request),
  };
}
