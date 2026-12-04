// Lab's Worker in unit tests: its HTTP API (worker/lab/labApi.ts) over a test database, reaching
// Runtime as Lab's Worker does over RPC, and its deliveries as Runtime reaches them over RPC
// (worker/lab/labDeliveries.ts, worker/runtimeLabDelivery.ts). A test that fakes Runtime's routes
// gives them as a `fetch`, and Lab's binding then runs Runtime's real methods for Lab over them,
// answered as Alchemy's Worker bridge answers (worker/runtime/testing/labRuntimeBinding.ts).
import { Effect } from "effect";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as Schema from "effect/Schema";
import type { ApplicationCallbacks } from "../../runtime/applicationCallbacks.ts";
import { labStub } from "../../runtime/testing/applicationCallbacks.ts";
import { deliveryAnswer, type DeliveryAnswer } from "../../runtime/testing/deliveryAnswer.ts";
import { labRuntimeBinding } from "../../runtime/testing/labRuntimeBinding.ts";
import { overTheBridge } from "../../runtime/testing/rpcBridge.ts";
import { labCallbacks } from "../../runtimeLabDelivery.ts";
import type { LabMethods, LabRefused } from "../../shared/contracts/lab.ts";
import type { LabRuntimeBinding, RpcClient } from "../../shared/contracts/runtime.ts";
import type { D1DatabaseCapability } from "../../shared/persistence/runDiagnosticsD1.ts";
import { labRouterConfig, labRoutes } from "../labApi.ts";
import { labDeliveries } from "../labDeliveries.ts";
import type { LabEnvironmentCapabilities, LabFetchBinding, LabStartupDeadlines } from "../types.ts";
import { requestLabRequiredStop } from "../labRuntimeClient.ts";
import { processLabStartupWork } from "../labStartupWork.ts";
import { labSqlOver, runLab, sqlClientOver } from "./labDatabase.ts";

/** A startup deadline as a test gives it: Lab's own, or one object per Run as Lab's earlier code. */
type TestStartupDeadlines =
  | LabStartupDeadlines
  | Readonly<{
      getByName(name: string): Readonly<{
        arm(runId: string, expiresAt: number): Promise<void>;
        wake(runId: string): Promise<void>;
      }>;
    }>;

/** Lab's environment as a test gives it. */
export type TestLabEnvironment = Readonly<{
  LAB_DB?: D1DatabaseCapability;
  RUNTIME_WORKER?: LabRuntimeBinding | LabFetchBinding;
  LAB_STARTUP_DEADLINE?: TestStartupDeadlines;
  ASSETS?: LabFetchBinding;
  ALLOWED_ORIGIN?: string;
}>;

const deadlinesOf = (given: TestStartupDeadlines): LabStartupDeadlines =>
  "getByName" in given
    ? {
        arm: (runId, expiresAt) => given.getByName(runId).arm(runId, expiresAt),
        wake: (runId) => given.getByName(runId).wake(runId),
      }
    : given;

/** Runtime's binding as Lab holds it, from a test's: its methods, or its routes as a `fetch`. */
const runtimeOf = (given: LabRuntimeBinding | LabFetchBinding): LabRuntimeBinding =>
  "startLabRun" in given ? given : labRuntimeBinding((request) => given.fetch(request));

/** Lab's routes' environment, from a test's. */
export const labEnvironment = (env: TestLabEnvironment): LabEnvironmentCapabilities => {
  const capabilities: Mutable<LabEnvironmentCapabilities> = {
    LAB_DB: env.LAB_DB === undefined ? undefined : labSqlOver(env.LAB_DB),
    RUNTIME_WORKER: env.RUNTIME_WORKER === undefined ? undefined : runtimeOf(env.RUNTIME_WORKER),
    LAB_STARTUP_DEADLINE:
      env.LAB_STARTUP_DEADLINE === undefined ? undefined : deadlinesOf(env.LAB_STARTUP_DEADLINE),
    ASSETS: env.ASSETS,
  };

  if (env.ALLOWED_ORIGIN !== undefined) capabilities.ALLOWED_ORIGIN = env.ALLOWED_ORIGIN;

  return capabilities;
};

type Mutable<Value> = { -readonly [Field in keyof Value]: Value[Field] };

/** Lab's HTTP API, answering one request with a test's environment. */
export const labWorkerTestHarness = {
  async fetch(request: Request, env: TestLabEnvironment): Promise<Response> {
    const { handler, dispose } = HttpRouter.toWebHandler(labRoutes(labEnvironment(env)), {
      routerConfig: labRouterConfig,
      disableLogger: true,
    });

    try {
      return await handler(request);
    } finally {
      await dispose();
    }
  },
};

/** Lab's methods as Runtime's typed stub reaches them, over a test database. */
function labOver(env: TestLabEnvironment): RpcClient<LabMethods> {
  if (env.LAB_DB === undefined) throw new Error("lab_test_database_missing");
  const deadlines = env.LAB_STARTUP_DEADLINE;

  return labMethodsOver(
    env.LAB_DB,
    deadlines === undefined ? undefined : (runId) => deadlinesOf(deadlines).wake(runId),
  );
}

/**
 * One delivery to Lab as Runtime's Run controller makes it, with what it carries and a test's
 * environment: Lab's answer, as Runtime's stub receives it. Lab decodes what it stores, so a test
 * may send what Runtime never would.
 */
const delivery =
  (method: "reportReadiness" | "recordTranscript" | "completeRun") =>
  (
    carried: Parameters<LabMethods[typeof method]>[0] | Schema.Json,
    env: TestLabEnvironment,
  ): Promise<DeliveryAnswer> => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Lab decodes each delivery where it stores it; the test sends what it names, which Lab refuses if it cannot read it.
    const sent = carried as never;

    return deliveryAnswer<unknown>(labOver(env)[method](sent));
  };

/** Runtime's readiness delivery to Lab. */
export const labReadiness = delivery("reportReadiness");

/** Runtime's transcript delivery to Lab. */
export const labTranscript = delivery("recordTranscript");

/** Runtime's terminal result delivery to Lab. */
export const labCompletion = delivery("completeRun");

/** One settlement of a Run's start by its startup deadline at `now`, with a test's environment. */
export function settleLabStartup(env: TestLabEnvironment, runId: string, now: number) {
  if (env.LAB_DB === undefined) throw new Error("lab_test_database_missing");
  const given = env.RUNTIME_WORKER;
  const runtime = given === undefined ? undefined : runtimeOf(given);

  return runLab(
    env.LAB_DB,
    processLabStartupWork(runId, now, (stopped) =>
      runtime === undefined ? Effect.succeed(null) : requestLabRequiredStop(runtime, stopped),
    ),
  );
}

/**
 * Lab's methods as Runtime's typed stub reaches them, over a test database, each answered as
 * Alchemy's Worker bridge answers it. `wake` stands for the Run's startup deadline.
 */
function labMethodsOver(
  d1: D1DatabaseCapability,
  wake: (runId: string) => Promise<void> = async () => undefined,
): RpcClient<LabMethods> {
  const methods = Effect.map(
    Effect.promise(() => sqlClientOver(d1)),
    (sql) => labDeliveries({ sql, wake: (runId) => Effect.promise(() => wake(runId)) }),
  );

  const call = <A>(method: (lab: LabMethods) => Effect.Effect<A, LabRefused>) =>
    overTheBridge(Effect.flatMap(methods, method));

  // Lab's binding as Runtime holds it: each method answered as Alchemy's bridge answers it.
  return labStub({
    confirmRun: (runId: string) => call((lab) => lab.confirmRun(runId)),
    reportReadiness: (callback: Parameters<LabMethods["reportReadiness"]>[0]) =>
      call((lab) => lab.reportReadiness(callback)),
    recordTranscript: (callback: Parameters<LabMethods["recordTranscript"]>[0]) =>
      call((lab) => lab.recordTranscript(callback)),
    completeRun: (result: Parameters<LabMethods["completeRun"]>[0]) =>
      call((lab) => lab.completeRun(result)),
  });
}

/**
 * Lab's deliveries as Runtime's Run controller reaches them: the callbacks Runtime makes from Lab's
 * RPC methods, over a test database. `wake` stands for the Run's startup deadline.
 */
export function labCallbacksOver(
  d1: D1DatabaseCapability,
  wake: (runId: string) => Promise<void> = async () => undefined,
): ApplicationCallbacks {
  return labCallbacks(labMethodsOver(d1, wake));
}
