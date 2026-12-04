// What Lab's routes are given (worker/lab.ts, worker/lab/labApi.ts).
import * as Context from "effect/Context";

import type { LabEnvironmentCapabilities } from "./types.ts";

/** What Lab's routes are given: Lab's environment. */
export class LabRoutes extends Context.Service<
  LabRoutes,
  Readonly<{ env: LabEnvironmentCapabilities }>
>()("voiceflare/lab/LabRoutes") {}
