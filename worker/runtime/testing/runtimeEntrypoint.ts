// Runtime's Worker as a test composition hosts it on workerd, outside Runtime's Alchemy entry
// (worker/runtimeHost.ts): Runtime's real methods for its application
// (`applicationRuntimeMethods`, worker/runtimeRunMethods.ts), with the combinations the composition
// declares, over the typed stubs of the Run controllers it binds, each method answering as
// Alchemy's Worker bridge does; and over HTTP only Runtime's own reads of a Run, as Runtime's local
// entry serves them (`localRuntimeHttp`), after the composition's own probes. A composition's typed
// entry module (`*.worker.testing.ts`) default-exports the class this makes, which Lab's binding,
// or a test's caller, calls over RPC.
import { makeRpcStub } from "@alchemy.run/cloudflare/Bridge";
import { WorkerEntrypoint } from "cloudflare:workers";
import { Effect, Redacted } from "effect";
import type { RuntimeDeclaration } from "../../runtime-core/host/declaration.ts";
import type { RunControllerMethods } from "../../runtime-core/host/operations.ts";
import { applicationRuntimeMethods } from "../../runtimeRunMethods.ts";
import { localRuntimeHttp, runtimeOperations, type RunControllers } from "../../runtimeWorker.ts";
import { RuntimeRefused, type RpcClient } from "../../shared/contracts/runtime.ts";
import type { ProviderKeyName } from "../../shared/contracts/conversationSelection.ts";
import type { RuntimeKeys } from "../types.ts";
import { bridgedRuntimeMethods, type BridgedRuntimeMethods } from "./rpcBridge.ts";

/** The providers' keys as a test composition binds them: as text, by name. */
type TestKeyBindings = Readonly<{ [Name in ProviderKeyName]?: string | undefined }>;

/** A test Runtime's environment: the providers' keys as text, and its Run controllers. */
export type TestRuntimeEnvironment = TestKeyBindings &
  Readonly<{ RUN_CONTROLLER: DurableObjectNamespace }>;

/**
 * The providers' keys a test composition binds, each `Redacted`, as Runtime's Worker reads them
 * from its bindings (`worker/runtimeHost.ts`).
 */
export function heldKeys(env: TestKeyBindings): RuntimeKeys {
  return Object.fromEntries(
    Object.entries(env).flatMap(([name, key]) =>
      name.endsWith("_API_KEY") && typeof key === "string" ? [[name, Redacted.make(key)]] : [],
    ),
  );
}

/** What a composition answers before Runtime: its own probes, or null for Runtime's reads. */
export type RuntimeFront<Env> = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
) => Response | Promise<Response> | null;

/** Runtime's parts over `env`: its application's methods, and its reads of a Run over HTTP. */
function runtimeOver(declaration: RuntimeDeclaration, env: TestRuntimeEnvironment) {
  const namespace = env.RUN_CONTROLLER;

  const controllers: RunControllers = (runId) =>
    makeRpcStub<RpcClient<RunControllerMethods>>(namespace.getByName(runId), {
      errors: [RuntimeRefused],
    });

  // The media upgrade, through the Run's controller's own `fetch`.
  const forward = (runId: string, request: Request) =>
    Effect.promise(() => namespace.getByName(runId).fetch(request));

  return {
    methods: bridgedRuntimeMethods(
      applicationRuntimeMethods(
        controllers,
        runtimeOperations(declaration, Effect.succeed(heldKeys(env))),
      ),
    ),
    reads: localRuntimeHttp(controllers, forward),
  };
}

/** The entrypoint class serving a test Runtime with the combinations `declaration` names. */
export function testRuntimeEntrypoint<Env extends TestRuntimeEnvironment>(
  declaration: RuntimeDeclaration,
  front?: RuntimeFront<Env>,
): new (ctx: ExecutionContext, env: Env) => WorkerEntrypoint<Env> & BridgedRuntimeMethods {
  return class TestRuntimeEntrypoint
    extends WorkerEntrypoint<Env>
    implements BridgedRuntimeMethods
  {
    #methods(): BridgedRuntimeMethods {
      return runtimeOver(declaration, this.env).methods;
    }

    override async fetch(request: Request): Promise<Response> {
      return (
        (await front?.(request, this.env, this.ctx)) ??
        Effect.runPromise(runtimeOver(declaration, this.env).reads(request))
      );
    }

    listConversationSelections() {
      return this.#methods().listConversationSelections();
    }

    checkConversationInput(...input: Parameters<BridgedRuntimeMethods["checkConversationInput"]>) {
      return this.#methods().checkConversationInput(...input);
    }

    checkConnection(...input: Parameters<BridgedRuntimeMethods["checkConnection"]>) {
      return this.#methods().checkConnection(...input);
    }

    startRun(...input: Parameters<BridgedRuntimeMethods["startRun"]>) {
      return this.#methods().startRun(...input);
    }

    continueConnection(...input: Parameters<BridgedRuntimeMethods["continueConnection"]>) {
      return this.#methods().continueConnection(...input);
    }

    stopRun(...input: Parameters<BridgedRuntimeMethods["stopRun"]>) {
      return this.#methods().stopRun(...input);
    }

    reportPresence(...input: Parameters<BridgedRuntimeMethods["reportPresence"]>) {
      return this.#methods().reportPresence(...input);
    }

    reportMediaReady(...input: Parameters<BridgedRuntimeMethods["reportMediaReady"]>) {
      return this.#methods().reportMediaReady(...input);
    }

    stopFailedStart(...input: Parameters<BridgedRuntimeMethods["stopFailedStart"]>) {
      return this.#methods().stopFailedStart(...input);
    }

    resolveStartAcceptance(...input: Parameters<BridgedRuntimeMethods["resolveStartAcceptance"]>) {
      return this.#methods().resolveStartAcceptance(...input);
    }

    openRunEvents(...input: Parameters<BridgedRuntimeMethods["openRunEvents"]>) {
      return this.#methods().openRunEvents(...input);
    }

    checkHealth() {
      return this.#methods().checkHealth();
    }
  };
}
