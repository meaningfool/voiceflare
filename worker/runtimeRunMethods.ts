// The operations on a Run that Runtime's methods for Lab serve (worker/shared/contracts/runtime.ts,
// `worker/runtimeLabMethods.ts`). Each operation on a Run calls the Run's controller over its typed
// RPC stub (`worker/runtime-core/host/operations.ts`), which refuses with `RuntimeRefused`; a call the
// controller did not answer is Runtime's own failure, `runtime_controller_failed`, with the
// platform's message. A Start delivers to the application its methods serve. Runtime's other
// operations answer from its declaration (`worker/runtimeWorker.ts`).
import type { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Effect, Stream } from "effect";
import { RuntimeRefused, type RunMethods } from "./shared/contracts/runtime.ts";
import type { RuntimeConnectionResult } from "./shared/contracts/runtimeConnection.ts";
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

/** The operations on a Run that an application calls, and Runtime's health. */
export function runMethods(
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
 * A Start for the application `application`: decoded as Runtime's routes decoded it, its delivery
 * target naming that application, then started by its Run's controller. Each refusal before the
 * controller names the Start not accepted.
 */
export const startFor =
  (controllers: RunControllers, application: "lab") =>
  (start: RuntimeStartRequest): Effect.Effect<RuntimeConnectionResult, RuntimeRefused> =>
    Effect.suspend(() => {
      const notAccepted = (error: string) =>
        Effect.fail(new RuntimeRefused({ status: 400, error, acceptance: "not_accepted" }));

      const parsed = parseRuntimeStartRequest(start);

      if (!parsed.ok) return notAccepted(parsed.error);
      const target = parsed.value.deliveryTarget;

      if (target === undefined) return notAccepted("runtime_delivery_unconfigured");

      if (target.integration !== application)
        return notAccepted("runtime_delivery_application_mismatch");

      return Effect.flatMap(controllerOf(controllers, parsed.value.runId), (controller) =>
        answered(controller.startRun(parsed.value)),
      );
    });
