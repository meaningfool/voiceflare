// Lab's startup deadline (#1328), an Alchemy Effect Durable Object, one instance per Lab Run: it
// fails a start that did not become live before its deadline, and sends a failed start's required
// stop until Runtime acknowledges it (`./labStartupWork.ts`), on Alchemy's durable callbacks
// (docs/plans/alchemy-migration.md, decision 5).
//
// - The deadline is a callback at the Run's absolute expiry, scheduled once, in the same storage
//   transaction that keeps the Run and its expiry; arming it with another expiry refuses, so a
//   deadline is never renewed.
// - A wake and each stop retry are a second callback. Alchemy persists each attempt before the
//   handler runs, and retries a handler that fails or never finishes: that retry is the recovery
//   wake. A handler claims its stop attempt in Lab's database before it calls Runtime.
// - Alchemy acknowledges a job in a separate transaction from the handler's writes, so a handler
//   can run twice: each decides from Lab's database as it stands, and a start is settled once.
// - Callback names and payloads are persisted contracts: a pending job names its callback and
//   carries `{ runId }`, decoded when it runs. An old name's handler stays registered until its
//   jobs drain.
// - The object's own alarm, which Alchemy calls after its due callbacks, picks up a wake the
//   earlier code stored and settles it as a callback. Lab's objects exist only on local stages.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import * as Alchemy from "alchemy";
import type { Callback, CallbackError } from "alchemy/Callback";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { LabDb } from "../../stack/databases.ts";
import type { LabRuntimeBinding } from "../shared/contracts/runtime.ts";
import {
  LabStartupDeadline,
  StartupDeadlineMismatch,
  type LabStartupDeadlineMethods,
} from "../labWorker.ts";
import type { LabDatabaseUnavailable } from "./persistence/labDatabase.ts";
import { requestLabRequiredStop } from "./labRuntimeClient.ts";
import { nextLabStartupWake, processLabStartupWork, stopRetryLimitMs } from "./labStartupWork.ts";

/** The callback at a Run's startup deadline. Its name and payload are persisted contracts. */
export const startupDeadlineCallback = "labStartupDeadline";

/** The callback of a wake and of each stop retry. Its name and payload are persisted contracts. */
export const startupSettlementCallback = "labStartupSettlement";

/** Each callback's payload: the Run it settles. */
const StartupJob = Schema.Struct({ runId: Schema.NonEmptyString });

type StartupJob = typeof StartupJob.Type;

/** The object's two callbacks, once registered. */
type StartupCallbacks = { deadline?: Callback<StartupJob>; settlement?: Callback<StartupJob> };

const decodeStartupJob = Schema.decodeUnknownOption(StartupJob);

/** The Run and its absolute expiry, kept when the deadline is armed. Stored state. */
const ArmedStartup = Schema.Struct({ runId: Schema.NonEmptyString, expiresAt: Schema.Finite });

const decodeArmedStartup = Schema.decodeUnknownOption(ArmedStartup);

/** The storage key of the armed Run, which the earlier code kept under the same name. */
const armedKey = "startup";

/** The storage key under which the earlier code kept a Run its wake had not yet settled. */
const earlierWakeKey = "runId";

/**
 * A handler that fails or never finishes runs again after 10 minutes, then less often, and at
 * least hourly once parked.
 */
const retry = { retry: { delay: stopRetryLimitMs, parkedDelay: "1 hour" } } as const;

/** What a startup deadline reads of Lab's environment: Runtime's binding. */
type DeadlineBindings = Readonly<{ RUNTIME_WORKER?: LabRuntimeBinding }>;

function logUndecodableJob(callback: string): void {
  console.error(
    JSON.stringify({ event: "lab_startup_job_undecodable", callback, service: "voiceflare-lab" }),
  );
}

/** Lab's startup-deadline object. */
export const labStartupDeadline = LabStartupDeadline.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const sql = yield* SQL.D1(yield* Cloudflare.D1.QueryDatabase(LabDb));
    const env: DeadlineBindings = yield* Cloudflare.Workers.WorkerEnvironment;
    const runtime = env.RUNTIME_WORKER;

    /** One required stop, or none while Lab has no binding to Runtime. */
    const stop = (runId: string) =>
      runtime === undefined ? Effect.succeed(null) : requestLabRequiredStop(runtime, runId);

    // The object's instance, which Alchemy's two-phase `make` takes as the outer Effect's value.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- SAFETY: a Durable Object's `make` takes an Effect whose value is the Effect each instance runs, as `RunController`'s does through `Effect.map`.
    return Effect.gen(function* () {
      // The instance's runtime, with which its methods read storage and schedule callbacks.
      const instance = yield* RuntimeContext;
      const inInstance = Effect.provideService(RuntimeContext, instance);

      /** The callbacks, once registered: a handler schedules the Run's next settlement. */
      const scheduled: StartupCallbacks = {};

      /** Settles the job's Run, then schedules its next settlement, if any. */
      const settle =
        (callback: string) =>
        (
          payload: unknown,
        ): Effect.Effect<void, LabDatabaseUnavailable | CallbackError, RuntimeContext> =>
          Effect.gen(function* () {
            const job = decodeStartupJob(payload);

            // A job that can never decode would only be retried: it is logged and dropped.
            if (Option.isNone(job)) return yield* Effect.sync(() => logUndecodableJob(callback));
            const { runId } = job.value;
            const now = yield* Clock.currentTimeMillis;

            const settled = yield* processLabStartupWork(runId, now, stop).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );

            if (settled === null) return;
            const next = nextLabStartupWake(settled, now);

            if (next === null) return;

            if (settled.status === "pending") {
              yield* (
                scheduled.deadline?.schedule(runId, {
                  at: settled.expiresAt,
                  payload: { runId },
                }) ?? Effect.void
              );

              return;
            }

            // Each stop attempt is progress, which resets the callback's retry budget.
            yield* (
              scheduled.settlement?.schedule(runId, {
                at: next,
                payload: { runId },
                progress: settled.stopAttemptCount,
              }) ?? Effect.void
            );
          });

      const deadline: Callback<StartupJob> = yield* Alchemy.makeCallback(
        startupDeadlineCallback,
        settle(startupDeadlineCallback),
        retry,
      );

      const settlement: Callback<StartupJob> = yield* Alchemy.makeCallback(
        startupSettlementCallback,
        settle(startupSettlementCallback),
        retry,
      );

      scheduled.deadline = deadline;
      scheduled.settlement = settlement;

      const armed = Effect.map(state.storage.get<unknown>(armedKey), (stored) =>
        Option.getOrUndefined(decodeArmedStartup(stored)),
      );

      const methods: LabStartupDeadlineMethods = {
        arm: (runId, expiresAt) =>
          state.storage
            .transaction(
              Effect.gen(function* () {
                const retained = yield* armed;

                if (retained !== undefined) {
                  if (retained.runId !== runId || retained.expiresAt !== expiresAt)
                    return yield* new StartupDeadlineMismatch();

                  return;
                }

                yield* state.storage.put(armedKey, { runId, expiresAt });
                yield* deadline.schedule(runId, { at: expiresAt, payload: { runId } });
              }),
            )
            .pipe(
              Effect.catchTags({
                CallbackError: Effect.die,
                DurableObjectStorageError: Effect.die,
              }),
              inInstance,
            ),
        wake: (runId) =>
          Effect.gen(function* () {
            const retained = yield* armed;

            if (retained !== undefined && retained.runId !== runId)
              return yield* new StartupDeadlineMismatch();
            yield* settlement.schedule(runId, { after: 0, payload: { runId } });
          }).pipe(Effect.catchTag("CallbackError", Effect.die), inInstance),
        alarm: () =>
          Effect.gen(function* () {
            const stored = yield* state.storage.get<unknown>(earlierWakeKey);

            if (typeof stored !== "string" || stored.length === 0) return;
            yield* state.storage.transaction(
              Effect.gen(function* () {
                yield* settlement.schedule(stored, { after: 0, payload: { runId: stored } });
                yield* state.storage.delete(earlierWakeKey);
              }),
            );
          }).pipe(
            Effect.catchTags({ CallbackError: Effect.die, DurableObjectStorageError: Effect.die }),
            inInstance,
          ),
      };

      return methods;
    });
  }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseBinding)),
);
