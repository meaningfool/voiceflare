// Runtime's Worker and its Run controller as Alchemy's classes (#1326): what the stack declares
// and what Lab binds. Runtime's entry makes them with the combinations it declares
// (`worker/runtimeHost.ts`); this module holds no Runtime code, so the stack's own project and
// Node's import of it read the classes alone.
//
// The Run controller's logical id is `INTERVIEW_RUNTIME_CONTROLLER` and its class name
// `RunController`.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Alchemy from "alchemy";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import { RuntimeRefused, type LabRuntimeMethods } from "./shared/contracts/runtime.ts";

/**
 * The names of the Run controller's typed RPC methods, one per operation on its Run. Their types
 * are `RunControllerMethods` (`worker/runtime-core/host/operations.ts`), which Runtime's entries
 * implement and call (`worker/runtimeHost.ts`); this module names them alone, so the projects that
 * read the class do not compile the host.
 */
export type RunControllerMethodName =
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
 * `RunController`: the migration that introduced that name deleted the class's earlier storage
 * (#983). A Run package 7 stored under it before the switch-over is ended on waking, never resumed
 * (`worker/runtime-core/host/store.ts`). Its stubs reconstruct a refusal as `RuntimeRefused`.
 */
export class RunController extends Cloudflare.DurableObject<RunController, RunControllerEntries>()(
  "INTERVIEW_RUNTIME_CONTROLLER",
  { className: "RunController", errors: [RuntimeRefused] },
) {}

/**
 * Runtime, as the stack declares it and Lab binds it. Its RPC methods are Lab's
 * (worker/shared/contracts/runtime.ts, #1328).
 */
export class Runtime extends Cloudflare.Worker<Runtime, LabRuntimeMethods>()("Runtime") {}

/**
 * The Layer Runtime's entry makes: Runtime's Worker, which the stack provides with what it gives
 * on the stage (stack/runtime.ts).
 */
export type RuntimeLayer = Layer.Layer<Runtime, never, Cloudflare.Providers | Alchemy.Stage>;
