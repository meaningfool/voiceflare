// Lab's callbacks as a Run controller hosted outside Runtime's Alchemy entry reaches them: the
// test compositions and the Node tests bind Lab as a plain service binding, and these make
// Runtime's callbacks over Alchemy's typed stub of it, as Runtime's entry does over its
// `bindWorker` stub (worker/runtimeHost.ts).
import { makeRpcStub } from "@alchemy.run/cloudflare/Bridge";
import type { ApplicationCallbacks } from "../applicationCallbacks.ts";
import { labCallbacks } from "../../runtimeLabDelivery.ts";
import type { ApplicationBindings } from "../../runtimeHostDelivery.ts";
import { LabRefused, type LabMethods } from "../../shared/contracts/lab.ts";
import type { RpcBinding } from "../../shared/contracts/rpcBinding.ts";
import type { RpcClient } from "../../shared/contracts/runtime.ts";

/** Lab's typed RPC stub over a plain service binding, reviving its refusals. */
export const labStub = (binding: RpcBinding<LabMethods>): RpcClient<LabMethods> =>
  makeRpcStub<RpcClient<LabMethods>>(binding, { errors: [LabRefused] });

/**
 * A Runtime environment that may also bind the test application, as `TEST_CALLBACK_WORKER`.
 * Runtime delivers a Start whose delivery target names `test` to it, as it delivers to any
 * application its configuration binds.
 */
export type TestApplicationEnvironment = ApplicationBindings &
  Readonly<{ TEST_CALLBACK_WORKER?: ApplicationCallbacks }>;

/**
 * A composition's environment with Lab's callbacks when it binds Lab as `Lab`, over its typed
 * stub, as Runtime's host reads them.
 */
export function withApplicationCallbacks<Environment extends object>(
  env: Environment & Readonly<{ Lab?: RpcBinding<LabMethods> }>,
): Environment & ApplicationBindings {
  return env.Lab === undefined
    ? env
    : { ...env, LAB_CALLBACK_WORKER: labCallbacks(labStub(env.Lab)) };
}
