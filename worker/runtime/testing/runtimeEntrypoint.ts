// Runtime's Worker as a test composition hosts it on workerd, outside Runtime's Alchemy entry
// (worker/runtimeHost.ts): Runtime's real methods for Lab (worker/runtimeLabMethods.ts), with the
// combinations the composition declares, over the typed stubs of the Run controllers it binds,
// each method answering as Alchemy's Worker bridge does; and over HTTP only Runtime's own reads of
// a Run (`localRuntimeReads`), after the composition's own probes. A composition's typed entry
// module (`*.worker.testing.ts`) default-exports the class this makes, which Lab's binding, or a
// test's caller, calls over RPC.
import { makeRpcStub } from "@alchemy.run/cloudflare/Bridge";
import { WorkerEntrypoint } from "cloudflare:workers";
import { Effect } from "effect";
import type { RuntimeDeclaration } from "../../runtime-core/host/declaration.ts";
import type { RunControllerMethods } from "../../runtime-core/host/operations.ts";
import { labRuntimeMethods } from "../../runtimeLabMethods.ts";
import { localRuntimeReads, runtimeOperations, type RunControllers } from "../../runtimeWorker.ts";
import { RuntimeRefused, type RpcClient } from "../../shared/contracts/runtime.ts";
import type { RuntimeKeys } from "../types.ts";
import { bridgedLabMethods, type BridgedLabMethods } from "./rpcBridge.ts";

/** A test Runtime's environment: the providers' keys as text, and its Run controllers. */
export type TestRuntimeEnvironment = RuntimeKeys &
  Readonly<{ INTERVIEW_RUNTIME_CONTROLLER: DurableObjectNamespace }>;

/** What a composition answers before Runtime: its own probes, or null for Runtime's reads. */
export type RuntimeFront<Env> = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
) => Response | Promise<Response> | null;

/** Runtime's parts over `env`: Lab's methods, and its reads of a Run over HTTP. */
function runtimeOver(declaration: RuntimeDeclaration, env: TestRuntimeEnvironment) {
  const namespace = env.INTERVIEW_RUNTIME_CONTROLLER;

  const controllers: RunControllers = (runId) =>
    makeRpcStub<RpcClient<RunControllerMethods>>(namespace.getByName(runId), {
      errors: [RuntimeRefused],
    });

  // The media upgrade, through the Run's controller's own `fetch`.
  const forward = (runId: string, request: Request) =>
    Effect.promise(() => namespace.getByName(runId).fetch(request));

  return {
    methods: bridgedLabMethods(
      labRuntimeMethods(controllers, runtimeOperations(declaration, Effect.succeed(env))),
    ),
    reads: localRuntimeReads(controllers, forward),
  };
}

/** The entrypoint class serving a test Runtime with the combinations `declaration` names. */
export function testRuntimeEntrypoint<Env extends TestRuntimeEnvironment>(
  declaration: RuntimeDeclaration,
  front?: RuntimeFront<Env>,
): new (ctx: ExecutionContext, env: Env) => WorkerEntrypoint<Env> & BridgedLabMethods {
  return class TestRuntimeEntrypoint extends WorkerEntrypoint<Env> implements BridgedLabMethods {
    #methods(): BridgedLabMethods {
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

    checkConversationInput(...input: Parameters<BridgedLabMethods["checkConversationInput"]>) {
      return this.#methods().checkConversationInput(...input);
    }

    startLabRun(...input: Parameters<BridgedLabMethods["startLabRun"]>) {
      return this.#methods().startLabRun(...input);
    }

    continueConnection(...input: Parameters<BridgedLabMethods["continueConnection"]>) {
      return this.#methods().continueConnection(...input);
    }

    stopRun(...input: Parameters<BridgedLabMethods["stopRun"]>) {
      return this.#methods().stopRun(...input);
    }

    reportPresence(...input: Parameters<BridgedLabMethods["reportPresence"]>) {
      return this.#methods().reportPresence(...input);
    }

    reportMediaReady(...input: Parameters<BridgedLabMethods["reportMediaReady"]>) {
      return this.#methods().reportMediaReady(...input);
    }

    stopFailedStart(...input: Parameters<BridgedLabMethods["stopFailedStart"]>) {
      return this.#methods().stopFailedStart(...input);
    }

    openRunEvents(...input: Parameters<BridgedLabMethods["openRunEvents"]>) {
      return this.#methods().openRunEvents(...input);
    }

    checkHealth() {
      return this.#methods().checkHealth();
    }
  };
}
