// Runtime's deliveries to Lab over Lab's RPC methods (#1328; worker/shared/contracts/lab.ts). A
// local Runtime binds Lab with `bindWorker` (worker/runtimeHost.ts), and its Run controller delivers
// through the callbacks every application implements, which `deliveryCallbacks` makes from that
// binding's typed RPC stub (worker/runtimeApplicationDelivery.ts); Lab refuses with `LabRefused`.
import type { ApplicationCallbacks } from "./runtime/applicationCallbacks.ts";
import { deliveryCallbacks } from "./runtimeApplicationDelivery.ts";
import type { LabMethods } from "./shared/contracts/lab.ts";
import type { RpcClient } from "./shared/contracts/runtime.ts";

/** Lab's callbacks over its typed RPC stub. */
export function labCallbacks(lab: RpcClient<LabMethods>): ApplicationCallbacks {
  return deliveryCallbacks(lab);
}
