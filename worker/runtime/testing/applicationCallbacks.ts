// The application's callbacks as a Run controller hosted outside Runtime's Alchemy entry reaches
// them: the test compositions and the Node tests bind the application as a plain service binding,
// and these make Runtime's callbacks over Alchemy's typed stub of it, as Runtime's entry does over
// its `bindWorker` stub (worker/runtimeHost.ts).
import { makeRpcStub } from "@alchemy.run/cloudflare/Bridge";
import { deliveryCallbacks } from "../../runtimeApplicationDelivery.ts";
import type { ApplicationBinding } from "../../runtimeHostDelivery.ts";
import { ApplicationRefused, type ApplicationMethods } from "../../shared/contracts/application.ts";
import type { RpcBinding } from "../../shared/contracts/rpcBinding.ts";
import type { RpcClient } from "../../shared/contracts/runtime.ts";

/** The application's typed RPC stub over a plain service binding, reviving its refusals. */
export const applicationStub = (
  binding: RpcBinding<ApplicationMethods>,
): RpcClient<ApplicationMethods> =>
  makeRpcStub<RpcClient<ApplicationMethods>>(binding, { errors: [ApplicationRefused] });

/**
 * A composition's environment with its application's callbacks when it binds the application as
 * `APPLICATION`, over its typed stub, as Runtime's host reads them.
 */
export function withApplicationCallbacks<Environment extends object>(
  env: Environment & Readonly<{ APPLICATION?: RpcBinding<ApplicationMethods> }>,
): Environment & ApplicationBinding {
  return env.APPLICATION === undefined
    ? env
    : { ...env, APPLICATION_CALLBACKS: deliveryCallbacks(applicationStub(env.APPLICATION)) };
}
