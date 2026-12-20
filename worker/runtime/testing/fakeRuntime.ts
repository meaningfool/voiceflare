// Runtime's binding as Lab holds it, for Lab's tests: a fake Runtime whose methods a test writes as
// Runtime's typed methods for its application (worker/shared/contracts/runtime.ts), each answering as Alchemy's
// Worker bridge does, so Lab's typed stub reads it as it would over RPC. Its catalog, its checks of
// a selection's input and of a connection, and its health are Runtime's own, as a Runtime holding
// the credentials the test names; any other method the test gives no fake for is a call Lab should not have made, and
// fails as a call Runtime did not answer. Its `fetch`, which carries a Run's media upgrade, is the
// test's.
import { Effect, Redacted } from "effect";
import { fullRuntime } from "../../runtime.local.ts";
import { runtimeOperations } from "../../runtimeWorker.ts";
import type { ApplicationRuntimeMethods, RuntimeBinding } from "../../shared/contracts/runtime.ts";
import type { RuntimeKeys } from "../types.ts";
import { bridgedRuntimeMethods } from "./rpcBridge.ts";

type MethodName = keyof ApplicationRuntimeMethods;

/** A fake Runtime: Lab's binding, and each method Lab called, in order. */
export type FakeRuntime = Readonly<{ binding: RuntimeBinding; calls: readonly MethodName[] }>;

/** A method the test gave no fake for. */
const unexpected = (method: MethodName) => () =>
  Effect.die(new Error(`Runtime's ${method} was not expected`));

/** Every key Runtime's providers need. */
const everyKey: RuntimeKeys = { OPENAI_API_KEY: Redacted.make("sk-test") };

/** A Run's media upgrade, which a test that forwards none never sends. */
const noUpgrade = async (): Promise<Response> => {
  throw new Error("Runtime's media upgrade was not expected");
};

/**
 * A fake Runtime with the methods `fakes` gives, beside Runtime's own catalog, input check and
 * health, as a Runtime holding `credentials` (by default every key its providers need).
 */
export function fakeRuntime(
  fakes: Partial<ApplicationRuntimeMethods> = {},
  options: Readonly<{
    credentials?: RuntimeKeys;
    fetch?: (request: Request) => Promise<Response>;
  }> = {},
): FakeRuntime {
  const calls: MethodName[] = [];
  const own = runtimeOperations(fullRuntime, Effect.succeed(options.credentials ?? everyKey));

  const methods: ApplicationRuntimeMethods = {
    listConversationSelections: own.listConversationSelections,
    checkConversationInput: own.checkConversationInput,
    checkConnection: own.checkConnection,
    checkHealth: own.checkHealth,
    startRun: unexpected("startRun"),
    continueConnection: unexpected("continueConnection"),
    stopRun: unexpected("stopRun"),
    reportPresence: unexpected("reportPresence"),
    reportMediaReady: unexpected("reportMediaReady"),
    stopFailedStart: unexpected("stopFailedStart"),
    resolveStartAcceptance: unexpected("resolveStartAcceptance"),
    openRunEvents: unexpected("openRunEvents"),
    ...fakes,
  };

  /** The method `name`, its call recorded. */
  const called = <Name extends MethodName>(name: Name): ApplicationRuntimeMethods[Name] => {
    calls.push(name);

    return methods[name];
  };

  return {
    binding: {
      ...bridgedRuntimeMethods({
        listConversationSelections: () => called("listConversationSelections")(),
        checkConversationInput: (check) => called("checkConversationInput")(check),
        checkConnection: (request) => called("checkConnection")(request),
        checkHealth: () => called("checkHealth")(),
        startRun: (start) => called("startRun")(start),
        continueConnection: (runId, connection) => called("continueConnection")(runId, connection),
        stopRun: (runId, stop) => called("stopRun")(runId, stop),
        reportPresence: (runId, mediaPresent) => called("reportPresence")(runId, mediaPresent),
        reportMediaReady: (runId) => called("reportMediaReady")(runId),
        stopFailedStart: (runId) => called("stopFailedStart")(runId),
        resolveStartAcceptance: (runId) => called("resolveStartAcceptance")(runId),
        openRunEvents: (runId, query) => called("openRunEvents")(runId, query),
      }),
      fetch: options.fetch ?? noUpgrade,
    },
    calls,
  };
}
