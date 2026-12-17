// Lab (#1328), an Effect Worker in Alchemy's class form, which runs only on a local stage: it serves
// `/_api` as an `HttpApi` and its page (worker/lab/labApi.ts), calls Runtime's RPC methods for its
// application, receives Runtime's deliveries for its Runs as the application's RPC methods
// (worker/lab/labDeliveries.ts), and hosts each Run's startup deadline as an Effect Durable Object
// on Alchemy's callbacks (worker/lab/labStartupDeadline.ts). Its classes are worker/labWorker.ts.
//
// Its bindings: Lab's database, yielded and read through Effect SQL; Runtime, which it calls and
// which binds it back; its startup-deadline objects; and its page's built files. Its props on the
// stage are stack/lab.ts.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import * as Effect from "effect/Effect";
import { LabDb } from "../stack/databases.ts";
import { labProps } from "../stack/lab.ts";
import { Lab, LabStartupDeadline } from "./labWorker.ts";
import { labHttp } from "./lab/labApi.ts";
import { labDeliveries } from "./lab/labDeliveries.ts";
import { labStartupDeadline } from "./lab/labStartupDeadline.ts";
import { LabStartupDeadlineUnavailable, type LabFetchBinding } from "./lab/types.ts";
import type { RuntimeBinding } from "./shared/contracts/runtime.ts";

export { LabStartupDeadline } from "./labWorker.ts";

/**
 * What Lab reads of its environment: Runtime's binding and its page's files, where bound, its
 * port, when its stage fixes one, and the extra local origin its developer allows, when one is
 * configured (stack/lab.ts).
 */
type LabBindings = Readonly<{
  RUNTIME_WORKER?: RuntimeBinding;
  ASSETS?: LabFetchBinding;
  LAB_PORT?: string;
  ALLOWED_ORIGIN?: string;
}>;

/** Lab's port, as its stage binds it; none when the stage binds none, or no port. */
const portOf = (bound: string | undefined) => {
  const port = Number(bound);

  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : undefined;
};

export default Lab.make(
  labProps(import.meta.url),
  Effect.gen(function* () {
    const sql = yield* SQL.D1(yield* Cloudflare.D1.QueryDatabase(LabDb));
    const deadlines = yield* LabStartupDeadline;
    const env: LabBindings = yield* Cloudflare.Workers.WorkerEnvironment;
    const deadline = (runId: string) => deadlines.getByName(runId);
    // Lab's routes call the startup deadlines with the Worker's services, each call in a scope of
    // its own; a call the object refuses, or that does not reach it, fails as unavailable.
    const services = yield* Effect.context<never>();

    const withServices = <A, E extends Readonly<{ message: string }>>(call: Effect.Effect<A, E>) =>
      Effect.provideContext(Effect.scoped(call), services).pipe(
        Effect.mapError(
          (failure) =>
            new LabStartupDeadlineUnavailable({
              reason: failure.message.length > 0 ? failure.message : "startup_deadline_unavailable",
            }),
        ),
      );

    const port = portOf(env.LAB_PORT);

    return {
      ...labDeliveries({
        sql,
        wake: (runId) => deadline(runId).wake(runId).pipe(Effect.orDie),
      }),
      fetch: labHttp({
        LAB_DB: sql,
        RUNTIME_WORKER: env.RUNTIME_WORKER,
        ASSETS: env.ASSETS,
        ...(port === undefined ? {} : { LAB_PORT: port }),
        ...(env.ALLOWED_ORIGIN === undefined ? {} : { ALLOWED_ORIGIN: env.ALLOWED_ORIGIN }),
        LAB_STARTUP_DEADLINE: {
          arm: (runId, expiresAt) => withServices(deadline(runId).arm(runId, expiresAt)),
          wake: (runId) => withServices(deadline(runId).wake(runId)),
        },
      }),
    };
  }).pipe(Effect.provide([labStartupDeadline, Cloudflare.D1.QueryDatabaseBinding])),
);
