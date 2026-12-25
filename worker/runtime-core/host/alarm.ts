/**
 * The clock driver's alarm: the one owner of the Durable Object's alarm. After each
 * write it sets the alarm at the earliest timer the clock holds, stored or in memory, or clears
 * it when none is set. It never waits for the platform inside a pass: the request goes out at
 * once, in the pass's own synchronous step, and a refusal is reported when it arrives, so the
 * next pass sets the alarm again. It counts the requests it sent, for the Run's summary, since
 * the object last started over: a purge of an object still in memory forgets them (`reset`).
 * The object retains each request until the platform answers it, and the alarm waits for them
 * before it returns (`background.ts`).
 *
 * It also wakes for the purge of the object's storage, once the object settled and its TTL elapsed
 * (`HostRetention`): each request asks for the earlier of the time it is given and the purge
 * scheduled (`store.ts`), or the next attempt when one failed or was put off.
 *
 * The purge (`purgeDueStorage`) deletes the alarm, then everything the object stored. It runs
 * before anything reads the object's Run: as the object opens (`hostLayer.ts`), so that an expired
 * Run is never restored, even one whose rows no longer decode, and as the alarm wakes an object
 * still in memory (`hostRun.ts`). One that fails is logged and tried again an hour later; when the
 * platform refuses the alarm for that attempt too, the object asks for it again, or tries the
 * deletion itself, at each call it takes meanwhile (`hostRun.ts`).
 *
 * The object's alarm handler runs through `wake`, which first forgets the alarm that fired: the
 * platform no longer holds it. The platform may fire before the host's clock reaches the time asked
 * for, and then nothing is due yet and the same time has to be asked for again.
 *
 * Piece: host
 * Implements: none
 * I/O: the Durable Object's alarm, and the deletion of its storage.
 */
import { Context, Data, Effect, Layer } from "effect";
import { HostBackground } from "./background.ts";
import { HostPlatform, type HostState } from "./services.ts";
import { RunStore, storedPurgeAt } from "./store.ts";

class AlarmRefused extends Data.TaggedError("AlarmRefused")<{ readonly cause: unknown }> {}

class PurgeFailed extends Data.TaggedError("PurgeFailed")<{ readonly cause: unknown }> {}

/** How long a purge that failed, or that could not be scheduled, waits before it is tried again. */
export const purgeRetryMs = 60 * 60 * 1_000;

/**
 * What came of a purge: none was due, the storage is gone, or it is tried again at `retryAt`, with
 * whether the platform took the alarm for that attempt (`armed`).
 */
type PurgeOutcome =
  | Readonly<{ status: "keep" }>
  | Readonly<{ status: "purged" }>
  | Readonly<{ status: "retry_scheduled"; retryAt: number; armed: boolean }>;

/** A request of the platform's alarm, whose refusal is logged. */
const requested = (request: () => Promise<void>, refused: Effect.Effect<void> = Effect.void) =>
  Effect.tryPromise({ try: request, catch: (cause) => new AlarmRefused({ cause }) }).pipe(
    Effect.catchTag("AlarmRefused", ({ cause }) =>
      Effect.andThen(refused, Effect.logError("The Run's alarm was refused", cause)),
    ),
  );

/**
 * Sets the alarm for a failed deletion's next attempt, at `retryAt`: whether the platform took it.
 * A refusal is logged.
 */
export const armPurgeRetry = (ctx: HostState, retryAt: number): Effect.Effect<boolean> =>
  Effect.tryPromise({
    try: () => ctx.storage.setAlarm(Math.ceil(retryAt)),
    catch: (cause) => new AlarmRefused({ cause }),
  }).pipe(
    Effect.as(true),
    Effect.catchTag("AlarmRefused", ({ cause }) =>
      Effect.as(Effect.logError("The Run's alarm was refused", cause), false),
    ),
  );

/**
 * Deletes everything the object stored, and its alarm, when the purge it holds is due at `now`.
 * With none due it answers at once, having only read. The alarm goes first: what is deleted never
 * leaves an alarm behind. A deletion that fails is logged and left to the alarm an hour on, which
 * the platform may refuse as well.
 */
export const purgeDueStorage = (ctx: HostState, now: number): Effect.Effect<PurgeOutcome> =>
  Effect.suspend(() => {
    const purgeAt = storedPurgeAt(ctx.storage.sql);

    if (purgeAt === null || now < purgeAt) return Effect.succeed<PurgeOutcome>({ status: "keep" });

    return Effect.tryPromise({
      try: async () => {
        await ctx.storage.deleteAlarm();
        await ctx.storage.deleteAll();
      },
      catch: (cause) => new PurgeFailed({ cause }),
    }).pipe(
      Effect.as<PurgeOutcome>({ status: "purged" }),
      Effect.catchTag("PurgeFailed", ({ cause }) =>
        Effect.gen(function* () {
          const retryAt = now + purgeRetryMs;
          yield* Effect.logError(
            "The Run's expired storage could not be deleted; it is tried again in an hour",
            cause,
          );
          const armed = yield* armPurgeRetry(ctx, retryAt);

          return { status: "retry_scheduled", retryAt, armed } satisfies PurgeOutcome;
        }),
      ),
    );
  });

export class RunAlarm extends Context.Service<
  RunAlarm,
  Readonly<{
    /** Sets the alarm at `at` or the purge's time, whichever comes first; null for neither. */
    arm(at: number | null): Effect.Effect<void>;
    /**
     * When the purge scheduled is next attempted: at its time, or at the attempt put off past it;
     * null when none is scheduled.
     */
    purgeDueAt(): number | null;
    /** Puts the purge off until `at`: the last one failed, or a Start is in flight. */
    postponePurge(at: number): void;
    /**
     * The object's alarm fired: runs `due`, which handles what fell due and sets the alarm again,
     * and returns once the work in flight has settled.
     */
    wake(due: Effect.Effect<void>): Effect.Effect<void>;
    /** How many times this instance set or cleared the alarm since the object last started over. */
    requests(): number;
    /**
     * The object's storage was deleted while it stayed in memory: forgets the alarm it asked for,
     * the requests it counted and the purge it put off, as a new instance would know none.
     */
    reset(): void;
  }>
>()("runtime-core/host/RunAlarm") {
  static readonly layer = Layer.effect(
    RunAlarm,
    Effect.gen(function* () {
      const { ctx } = yield* HostPlatform;
      const store = yield* RunStore;
      const background = yield* HostBackground;
      // The alarm the platform holds, as this instance last asked for it; unknown after a restart
      // and once the alarm fired, so the next pass asks again.
      let armed: number | null | undefined;
      let requests = 0;
      /** The purge's next attempt, when it was put off past its time. */
      let nextPurgeAttemptAt: number | null = null;

      // A purge past its time never asks for an alarm in the past, which would fire at once and
      // again.
      const purgeDueAt = () => {
        const purgeAt = store.purgeAt();

        return purgeAt === null || nextPurgeAttemptAt === null
          ? purgeAt
          : Math.max(purgeAt, nextPurgeAttemptAt);
      };

      return RunAlarm.of({
        requests: () => requests,
        reset: () => {
          armed = undefined;
          requests = 0;
          nextPurgeAttemptAt = null;
        },
        purgeDueAt,
        postponePurge: (at) => {
          nextPurgeAttemptAt = at;
        },
        arm: (timer) =>
          Effect.gen(function* () {
            const purge = purgeDueAt();
            const next = timer === null ? purge : purge === null ? timer : Math.min(timer, purge);
            // The platform drops a fraction of a millisecond, which would fire the alarm early.
            const at = next === null ? null : Math.ceil(next);

            if (at === armed) return;
            armed = at;
            requests += 1;
            const request = at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at);
            yield* background.awaited(
              requested(
                () => request,
                Effect.sync(() => {
                  if (armed === at) armed = undefined;
                }),
              ),
            );
          }),
        // It returns once the work it, or the object's restart before it, set going has settled:
        // an alarm that returned early could let the platform drop the object mid hang-up or mid
        // delivery.
        wake: (due) =>
          Effect.gen(function* () {
            armed = undefined;
            yield* due;
            yield* background.settled;
          }),
      });
    }),
  );
}
