// Lab's Worker in unit tests: its HTTP API (worker/lab/labApi.ts) over a test database, reaching
// Runtime as Lab's Worker does over RPC, and its deliveries as Runtime reaches them over RPC
// (worker/lab/labDeliveries.ts, worker/runtimeApplicationDelivery.ts). A test gives Runtime's binding as
// Lab holds it, such as a fake Runtime's (worker/runtime/testing/fakeRuntime.ts).
import { Effect } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import type * as Schema from "effect/Schema";
import { applicationStub } from "../../runtime/testing/applicationCallbacks.ts";
import { deliveryAnswer, type DeliveryAnswer } from "../../runtime/testing/deliveryAnswer.ts";
import { overTheBridge } from "../../runtime/testing/rpcBridge.ts";
import type { ApplicationMethods, ApplicationRefused } from "../../shared/contracts/application.ts";
import type { RuntimeBinding, RpcClient } from "../../shared/contracts/runtime.ts";
import type { D1DatabaseCapability } from "../../shared/testing/d1.ts";
import type { StructuredLogSink } from "../../shared/structuredLog.ts";
import { labHttp } from "../labApi.ts";
import { labDeliveries } from "../labDeliveries.ts";
import {
  LabStartupDeadlineUnavailable,
  type LabEnvironmentCapabilities,
  type LabFetchBinding,
} from "../types.ts";
import { requestLabRequiredStop } from "../labRuntimeClient.ts";
import { processLabStartupWork } from "../labStartupWork.ts";
import { labSqlOver, runLab, sqlClientOver } from "./labDatabase.ts";

/** Lab's Runs' startup deadlines, as Lab's routes call them. */
type LabStartupDeadlines = NonNullable<LabEnvironmentCapabilities["LAB_STARTUP_DEADLINE"]>;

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
  RUNTIME_WORKER?: RuntimeBinding;
  LAB_STARTUP_DEADLINE?: TestStartupDeadlines;
  ASSETS?: LabFetchBinding;
  LAB_PORT?: number;
  ALLOWED_ORIGIN?: string;
  /** Where Lab's structured log lines go: the console's error stream unless a test gives one. */
  log?: StructuredLogSink;
}>;

/** A call to a test's startup-deadline object, which fails as unavailable when the object rejects. */
const objectCall = (call: () => Promise<void>) =>
  Effect.tryPromise({
    try: call,
    catch: (rejected) =>
      new LabStartupDeadlineUnavailable({
        reason: rejected instanceof Error ? rejected.message : "startup_deadline_unavailable",
      }),
  });

const deadlinesOf = (given: TestStartupDeadlines): LabStartupDeadlines =>
  "getByName" in given
    ? {
        arm: (runId, expiresAt) => objectCall(() => given.getByName(runId).arm(runId, expiresAt)),
        wake: (runId) => objectCall(() => given.getByName(runId).wake(runId)),
      }
    : given;

/** Lab's routes' environment, from a test's. */
const labEnvironment = (env: TestLabEnvironment): LabEnvironmentCapabilities => {
  const capabilities: Mutable<LabEnvironmentCapabilities> = {
    LAB_DB: env.LAB_DB === undefined ? undefined : labSqlOver(env.LAB_DB),
    RUNTIME_WORKER: env.RUNTIME_WORKER,
    LAB_STARTUP_DEADLINE:
      env.LAB_STARTUP_DEADLINE === undefined ? undefined : deadlinesOf(env.LAB_STARTUP_DEADLINE),
    ASSETS: env.ASSETS,
  };

  if (env.LAB_PORT !== undefined) capabilities.LAB_PORT = env.LAB_PORT;

  if (env.ALLOWED_ORIGIN !== undefined) capabilities.ALLOWED_ORIGIN = env.ALLOWED_ORIGIN;

  if (env.log !== undefined) capabilities.log = env.log;

  return capabilities;
};

type Mutable<Value> = { -readonly [Field in keyof Value]: Value[Field] };

/**
 * Lab's HTTP handler, as its Worker serves it (`labHttp`), answering one request with a test's
 * environment.
 */
export const labWorkerTestHarness = {
  fetch: (request: Request, env: TestLabEnvironment): Promise<Response> =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(labHttp(labEnvironment(env)), (handle) =>
          Effect.promise(() => HttpEffect.toWebHandler(handle)(request)),
        ),
      ),
    ),
};

/** Lab's methods as Runtime's typed stub reaches them, over a test database. */
function labOver(env: TestLabEnvironment): RpcClient<ApplicationMethods> {
  if (env.LAB_DB === undefined) throw new Error("lab_test_database_missing");
  const deadlines = env.LAB_STARTUP_DEADLINE;

  return labMethodsOver(
    env.LAB_DB,
    deadlines === undefined
      ? undefined
      : (runId) => Effect.orDie(deadlinesOf(deadlines).wake(runId)),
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
    carried: Parameters<ApplicationMethods[typeof method]>[0] | Schema.Json,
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
  const runtime = env.RUNTIME_WORKER;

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
  wake: (runId: string) => Effect.Effect<void> = () => Effect.void,
): RpcClient<ApplicationMethods> {
  const methods = Effect.map(
    Effect.promise(() => sqlClientOver(d1)),
    (sql) => labDeliveries({ sql, wake }),
  );

  const call = <A>(method: (lab: ApplicationMethods) => Effect.Effect<A, ApplicationRefused>) =>
    overTheBridge(Effect.flatMap(methods, method));

  // Lab's binding as Runtime holds it: each method answered as Alchemy's bridge answers it.
  return applicationStub({
    confirmRun: (runId: string) => call((lab) => lab.confirmRun(runId)),
    reportReadiness: (callback: Parameters<ApplicationMethods["reportReadiness"]>[0]) =>
      call((lab) => lab.reportReadiness(callback)),
    recordTranscript: (callback: Parameters<ApplicationMethods["recordTranscript"]>[0]) =>
      call((lab) => lab.recordTranscript(callback)),
    completeRun: (result: Parameters<ApplicationMethods["completeRun"]>[0]) =>
      call((lab) => lab.completeRun(result)),
  });
}
