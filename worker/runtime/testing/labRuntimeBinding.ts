// Runtime's binding as Lab holds it, for Lab's tests and the test compositions: a fake Runtime
// whose answers a test writes as Runtime's former routes' responses (`routedLabMethods`,
// ./runtimeRoutes.ts), each method answering as Alchemy's Worker bridge does, so Lab's typed stub
// reads it as it would over RPC; `fetch` reaches the same routes, as Lab's media upgrade does.
import { Effect } from "effect";
import type { LabRuntimeBinding, LabRuntimeMethods } from "../../shared/contracts/runtime.ts";
import { overTheBridge } from "./rpcBridge.ts";
import { routedLabMethods } from "./runtimeRoutes.ts";

type Methods = Omit<LabRuntimeBinding, "fetch">;

/** Lab's methods over `methods`, each answering as the bridge does. */
export function bridgedLabMethods(methods: LabRuntimeMethods): Methods {
  return {
    listConversationSelections: () => overTheBridge(methods.listConversationSelections()),
    checkConversationInput: (check) => overTheBridge(methods.checkConversationInput(check)),
    startLabRun: (start) => overTheBridge(methods.startLabRun(start)),
    continueConnection: (runId, connection) =>
      overTheBridge(methods.continueConnection(runId, connection)),
    stopRun: (runId, stop) => overTheBridge(methods.stopRun(runId, stop)),
    reportPresence: (runId, mediaPresent) =>
      overTheBridge(methods.reportPresence(runId, mediaPresent)),
    reportMediaReady: (runId) => overTheBridge(methods.reportMediaReady(runId)),
    stopFailedStart: (runId) => overTheBridge(methods.stopFailedStart(runId)),
    openRunEvents: (runId, query) => overTheBridge(methods.openRunEvents(runId, query)),
    checkHealth: () => overTheBridge(methods.checkHealth()),
  };
}

/** Runtime's binding over `routes`: Lab's methods, and `fetch`, both answered by them. */
export function labRuntimeBinding(
  routes: (request: Request) => Response | Promise<Response>,
): LabRuntimeBinding {
  return {
    ...bridgedLabMethods(
      routedLabMethods((request) => Effect.promise(async () => routes(request))),
    ),
    fetch: async (request: Request) => routes(request),
  };
}
