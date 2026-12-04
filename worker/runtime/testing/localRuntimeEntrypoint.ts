// A local Runtime's Worker as a test composition hosts it (./localRuntime.ts): Runtime's real
// methods for Lab, each answering as Alchemy's Worker bridge does, over the Run controllers the
// composition binds, and over HTTP its former routes, after the composition's own probes. A
// composition default-exports the class this makes, which Lab's binding calls over RPC.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { RuntimeDeclaration } from "../../runtime-core/host/declaration.ts";
import type { LabRuntimeBinding } from "../../shared/contracts/runtime.ts";
import { bridgedLabMethods } from "./labRuntimeBinding.ts";
import { localRuntime, type LocalRuntimeEnvironment } from "./localRuntime.ts";

/** What a composition answers before Runtime: its own probes, or null for Runtime's routes. */
type Front<Env> = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
) => Response | Promise<Response> | null;

type Methods = Omit<LabRuntimeBinding, "fetch">;

/** The entrypoint class serving a local Runtime with the combinations `declaration` names. */
export function localRuntimeEntrypoint<Env extends LocalRuntimeEnvironment>(
  declaration: RuntimeDeclaration,
  front?: Front<Env>,
): new (ctx: ExecutionContext, env: Env) => WorkerEntrypoint<Env> & Methods {
  return class LocalRuntimeEntrypoint extends WorkerEntrypoint<Env> {
    #methods(): Methods {
      const { methods } = localRuntime(declaration, this.env);

      return bridgedLabMethods(methods);
    }

    override async fetch(request: Request): Promise<Response> {
      return (
        (await front?.(request, this.env, this.ctx)) ??
        localRuntime(declaration, this.env).fetch(request)
      );
    }

    listConversationSelections() {
      return this.#methods().listConversationSelections();
    }

    checkConversationInput(...input: Parameters<Methods["checkConversationInput"]>) {
      return this.#methods().checkConversationInput(...input);
    }

    startLabRun(...input: Parameters<Methods["startLabRun"]>) {
      return this.#methods().startLabRun(...input);
    }

    continueConnection(...input: Parameters<Methods["continueConnection"]>) {
      return this.#methods().continueConnection(...input);
    }

    stopRun(...input: Parameters<Methods["stopRun"]>) {
      return this.#methods().stopRun(...input);
    }

    reportPresence(...input: Parameters<Methods["reportPresence"]>) {
      return this.#methods().reportPresence(...input);
    }

    reportMediaReady(...input: Parameters<Methods["reportMediaReady"]>) {
      return this.#methods().reportMediaReady(...input);
    }

    stopFailedStart(...input: Parameters<Methods["stopFailedStart"]>) {
      return this.#methods().stopFailedStart(...input);
    }

    openRunEvents(...input: Parameters<Methods["openRunEvents"]>) {
      return this.#methods().openRunEvents(...input);
    }

    checkHealth() {
      return this.#methods().checkHealth();
    }
  };
}
