// A method's answer as Alchemy's Worker and Durable Object bridges send it, for the test
// compositions and the tests that serve Runtime's methods or a Run controller's outside the stack,
// so a caller's typed stub reads it as it would over RPC.
import { ErrorTag, encodeRpcError } from "alchemy/Rpc";
import { Cause, Effect, Exit } from "effect";

import type {
  ApplicationRuntimeMethods,
  RuntimeBinding,
  RuntimeRefused,
} from "../../shared/contracts/runtime.ts";

/**
 * A method's answer as Alchemy's bridge sends it: its value; its typed failure as the error
 * envelope the caller's stub revives; a defect thrown.
 */
export async function overTheBridge<Value, Refusal = RuntimeRefused>(
  answer: Effect.Effect<Value, Refusal>,
): Promise<Value> {
  const exit = await Effect.runPromiseExit(answer);

  if (Exit.isSuccess(exit)) return exit.value;
  const refusal = exit.cause.reasons.find(Cause.isFailReason);

  if (refusal === undefined) throw Cause.squash(exit.cause);
  const envelope = { _tag: ErrorTag, error: encodeRpcError(refusal.error) };

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: answered in place of the method's value, as the bridge answers it; the caller's stub fails with its refusal before a caller sees it.
  return envelope as never;
}

/** Runtime's methods for its application, each answering as Alchemy's Worker bridge does. */
export type BridgedRuntimeMethods = Omit<RuntimeBinding, "fetch">;

/** Runtime's methods over `methods`, each answering as the bridge does. */
export function bridgedRuntimeMethods(methods: ApplicationRuntimeMethods): BridgedRuntimeMethods {
  return {
    listConversationSelections: () => overTheBridge(methods.listConversationSelections()),
    checkConversationInput: (check) => overTheBridge(methods.checkConversationInput(check)),
    checkConnection: (request) => overTheBridge(methods.checkConnection(request)),
    startRun: (start) => overTheBridge(methods.startRun(start)),
    continueConnection: (runId, connection) =>
      overTheBridge(methods.continueConnection(runId, connection)),
    stopRun: (runId, stop) => overTheBridge(methods.stopRun(runId, stop)),
    reportPresence: (runId, mediaPresent) =>
      overTheBridge(methods.reportPresence(runId, mediaPresent)),
    reportMediaReady: (runId) => overTheBridge(methods.reportMediaReady(runId)),
    stopFailedStart: (runId) => overTheBridge(methods.stopFailedStart(runId)),
    resolveStartAcceptance: (runId) => overTheBridge(methods.resolveStartAcceptance(runId)),
    openRunEvents: (runId, query) => overTheBridge(methods.openRunEvents(runId, query)),
    checkHealth: () => overTheBridge(methods.checkHealth()),
  };
}
