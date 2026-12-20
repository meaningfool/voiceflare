// Runtime's RPC methods for its one bound application (1:1; worker/shared/contracts/runtime.ts).
// Each operation on a Run calls the Run's controller over its typed RPC stub
// (`worker/runtime-core/host/operations.ts`), which refuses with `RuntimeRefused`; a call the
// controller did not answer is Runtime's own failure, `runtime_controller_failed`, with the
// platform's message. A Start names no delivery target: Runtime gives it the one for its bound
// application, from the Start's run id. Runtime's catalog, its check of a selection's input, its
// check of a connection and its health answer from its declaration (`worker/runtimeWorker.ts`).
import type { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Effect, Stream } from "effect";
import {
  RuntimeRefused,
  type ApplicationRuntimeMethods,
  type RunMethods,
} from "./shared/contracts/runtime.ts";
import type { RuntimeConnectionResult } from "./shared/contracts/runtimeConnection.ts";
import { applicationDeliveryTarget } from "./shared/contracts/runtimeDelivery.ts";
import {
  parseRuntimeStartRequest,
  type RuntimeStartRequest,
} from "./shared/contracts/runtimeStart.ts";
import type { RunControllers, RuntimeOperations } from "./runtimeWorker.ts";

/** A call the Run's controller did not answer, as Runtime refuses it. */
const unanswered = ({ cause }: RpcCallError) =>
  Effect.fail(
    new RuntimeRefused({
      status: 500,
      error: "runtime_controller_failed",
      detail: cause instanceof Error ? cause.message : String(cause),
    }),
  );

/** A call to a Run's controller: its answer, or its refusal. */
const answered = <Value>(
  call: Effect.Effect<Value, RuntimeRefused | RpcCallError>,
): Effect.Effect<Value, RuntimeRefused> => Effect.catchTag(call, "RpcCallError", unanswered);

/** A Run's controller, once its run id names one: an empty run id names none. */
const controllerOf = (controllers: RunControllers, runId: string) =>
  runId.trim().length === 0
    ? Effect.fail(new RuntimeRefused({ status: 400, error: "missing_run_id" }))
    : Effect.succeed(controllers(runId));

/** The operations on a Run that the application calls, and Runtime's health. */
function runMethods(
  controllers: RunControllers,
  operations: Pick<RuntimeOperations, "checkHealth">,
): RunMethods {
  const onRun = <Value>(
    runId: string,
    call: (
      controller: ReturnType<RunControllers>,
    ) => Effect.Effect<Value, RuntimeRefused | RpcCallError>,
  ) => Effect.flatMap(controllerOf(controllers, runId), (controller) => answered(call(controller)));

  return {
    continueConnection: (runId, connection) =>
      onRun(runId, (controller) => controller.continueConnection(runId, connection)),
    stopRun: (runId, stop) => onRun(runId, (controller) => controller.stopRun(runId, stop)),
    reportPresence: (runId, mediaPresent) =>
      onRun(runId, (controller) => controller.reportPresence(runId, mediaPresent)),
    reportMediaReady: (runId) => onRun(runId, (controller) => controller.reportMediaReady(runId)),
    stopFailedStart: (runId) => onRun(runId, (controller) => controller.stopFailedStart(runId)),
    resolveStartAcceptance: (runId) =>
      onRun(runId, (controller) => controller.resolveStartAcceptance(runId)),
    // The stream itself, unread: the Run's object writes it, and ends it when the caller cancels
    // it, the Run ends or the requested duration passes. Runtime hands it on as a web stream, so
    // the caller reads each event as it is written.
    openRunEvents: (runId, query) =>
      onRun(runId, (controller) =>
        Effect.map(controller.openRunEvents(runId, query), (events) =>
          Stream.toReadableStream(events),
        ),
      ),
    checkHealth: operations.checkHealth,
  };
}

/**
 * A Start: decoded as Runtime's routes decoded it, refused when it names a field the contract does
 * not, a delivery target among them, then started by its Run's controller with the delivery target
 * of Runtime's bound application for its run id. Each refusal before the controller names the
 * Start not accepted.
 */
const startRun =
  (controllers: RunControllers) =>
  (start: RuntimeStartRequest): Effect.Effect<RuntimeConnectionResult, RuntimeRefused> =>
    Effect.suspend(() => {
      const parsed = parseRuntimeStartRequest(start);

      if (!parsed.ok)
        return Effect.fail(
          new RuntimeRefused({ status: 400, error: parsed.error, acceptance: "not_accepted" }),
        );
      const { value } = parsed;

      return Effect.flatMap(controllerOf(controllers, value.runId), (controller) =>
        answered(
          controller.startRun({ ...value, deliveryTarget: applicationDeliveryTarget(value.runId) }),
        ),
      );
    });

/** Runtime's methods for its application, over the Runs' controllers and its own operations. */
export function applicationRuntimeMethods(
  controllers: RunControllers,
  operations: RuntimeOperations,
): ApplicationRuntimeMethods {
  return {
    ...runMethods(controllers, operations),
    listConversationSelections: operations.listConversationSelections,
    checkConversationInput: operations.checkConversationInput,
    checkConnection: operations.checkConnection,
    startRun: startRun(controllers),
  };
}
