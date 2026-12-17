// Runtime's deliveries over its application's RPC methods (#1328): the one application Runtime's
// entry binds serves one method per delivery (worker/shared/contracts/application.ts), and its Run
// controller delivers through the callbacks (`ApplicationCallbacks`) this makes from those methods'
// typed RPC stub. The application's refusal crosses as `ApplicationRefused`, which this revives
// with its status, its error code and the receipt it stored, and a call the application did not
// answer, `RpcCallError` on the stub, becomes `ApplicationUnanswered` with the platform's failure
// as its cause, which the delivery classifies as a transport failure
// (worker/runtime-core/host/delivery.ts).
import type { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Effect } from "effect";
import {
  ApplicationUnanswered,
  type ApplicationCallbacks,
} from "./runtime/applicationCallbacks.ts";
import { ApplicationRefused, type ApplicationMethods } from "./shared/contracts/application.ts";
import type { RpcClient } from "./shared/contracts/runtime.ts";

/**
 * One delivery's answer, with the application's refusal and its silence as Runtime reads them. A
 * refusal arrives as the bridge sent it, by its `_tag`; Runtime keeps its status, its error code
 * and the receipt the application stored, each when the refusal names it.
 */
const answered = <Value>(
  call: Effect.Effect<Value, ApplicationRefused | RpcCallError>,
): Effect.Effect<Value, ApplicationRefused | ApplicationUnanswered> =>
  call.pipe(
    Effect.catchTag("ApplicationRefused", ({ status, error, receipt }) =>
      Effect.fail(
        new ApplicationRefused({
          status,
          ...(error === undefined ? {} : { error }),
          ...(receipt === undefined ? {} : { receipt }),
        }),
      ),
    ),
    Effect.catchTag("RpcCallError", ({ cause }) =>
      Effect.fail(new ApplicationUnanswered({ cause })),
    ),
  );

/** The callbacks of the application, over its methods' typed RPC stub. */
export function deliveryCallbacks(
  application: RpcClient<ApplicationMethods>,
): ApplicationCallbacks {
  return {
    confirmRun: (runId) => answered(application.confirmRun(runId)),
    reportReadiness: (callback) => answered(application.reportReadiness(callback)),
    recordTranscript: (callback) => answered(application.recordTranscript(callback)),
    completeRun: (result) => answered(application.completeRun(result)),
  };
}
