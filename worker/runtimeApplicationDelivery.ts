// Runtime's deliveries over an application's RPC methods (#1328): each application Runtime binds
// serves one method per delivery (worker/shared/contracts/lab.ts), and its Run controller delivers
// through the callbacks every application implements (`ApplicationCallbacks`), which this makes
// from those methods' typed RPC stub. The application's refusal becomes `ApplicationRefused`, with
// its status, and a call the application did not answer, `RpcCallError` on the stub, becomes
// `ApplicationUnanswered` with the platform's failure as its cause, which the delivery classifies
// as a transport failure (worker/runtime-core/host/delivery.ts).
import type { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Effect } from "effect";
import {
  ApplicationRefused,
  ApplicationUnanswered,
  type ApplicationCallbacks,
} from "./runtime/applicationCallbacks.ts";
import type { LabMethods, LabRefused } from "./shared/contracts/lab.ts";
import type { RpcClient } from "./shared/contracts/runtime.ts";

/** An application's deliveries as Runtime's RPC stub answers them. */
export type DeliveryMethods = RpcClient<LabMethods>;

/** One delivery's answer, with the application's refusal and its silence as Runtime reads them. */
const answered = <Value>(
  call: Effect.Effect<Value, LabRefused | RpcCallError>,
): Effect.Effect<Value, ApplicationRefused | ApplicationUnanswered> =>
  call.pipe(
    Effect.catchTag("LabRefused", ({ status, error }) =>
      Effect.fail(
        error === undefined
          ? new ApplicationRefused({ status })
          : new ApplicationRefused({ status, error }),
      ),
    ),
    Effect.catchTag("RpcCallError", ({ cause }) =>
      Effect.fail(new ApplicationUnanswered({ cause })),
    ),
  );

/** The callbacks of an application, over its methods' typed RPC stub. */
export function deliveryCallbacks(application: DeliveryMethods): ApplicationCallbacks {
  return {
    confirmRun: (runId) => answered(application.confirmRun(runId)),
    reportReadiness: (callback) => answered(application.reportReadiness(callback)),
    recordTranscript: (callback) => answered(application.recordTranscript(callback)),
    completeRun: (result) => answered(application.completeRun(result)),
  };
}
