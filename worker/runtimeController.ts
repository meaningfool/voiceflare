// Runtime's Worker and its Run controller as Alchemy's classes (#1326): what the stack declares
// and what Runtime's one bound application binds. Runtime's entry makes them with the combinations
// it declares (`worker/runtimeHost.ts`); this module holds no Runtime code, so the stack's own
// project and Node's import of it read the classes alone.
//
// The Run controller's logical id is `RUN_CONTROLLER` and its class name `RunController`. Its
// namespace and stored objects follow the class name: renaming the logical id under the same
// class name, as #76 did, ships no Durable Object migration.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import { RuntimeRefused, type ApplicationRuntimeMethods } from "./shared/contracts/runtime.ts";

/**
 * The names of the Run controller's typed RPC methods, one per operation on its Run. Their types
 * are `RunControllerMethods` (`worker/runtime-core/host/operations.ts`), which Runtime's entries
 * implement and call (`worker/runtimeHost.ts`); this module names them alone, so the projects that
 * read the class do not compile the host.
 */
type RunControllerMethodName =
  | "startRun"
  | "continueConnection"
  | "stopRun"
  | "reportPresence"
  | "reportMediaReady"
  | "stopFailedStart"
  | "resolveStartAcceptance"
  | "openRunEvents"
  | "readState"
  | "readDiagnostics";

/**
 * The Run controller's entries: its typed RPC methods, each refusing with `RuntimeRefused`;
 * `fetch`, which serves only the browser's media attachment, a WebSocket upgrade RPC cannot carry;
 * and the object's native alarm.
 */
export type RunControllerEntries = {
  readonly [Name in RunControllerMethodName]: (
    ...args: never[]
  ) => Effect.Effect<unknown, RuntimeRefused>;
} & {
  fetch: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest>;
  alarm: () => Effect.Effect<void>;
};

/**
 * Runtime's Durable Object, one instance per Run, addressed by run id. It is deployed as
 * `RunController`. Its stubs reconstruct a refusal as `RuntimeRefused`.
 */
export class RunController extends Cloudflare.DurableObject<RunController, RunControllerEntries>()(
  "RUN_CONTROLLER",
  { className: "RunController", errors: [RuntimeRefused] },
) {}

/**
 * Runtime, as the stack declares it and its application binds it. Its RPC methods are its
 * application's (worker/shared/contracts/runtime.ts, #1328).
 */
export class Runtime extends Cloudflare.Worker<Runtime, ApplicationRuntimeMethods>()("Runtime") {}
