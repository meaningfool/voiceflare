/**
 * The clock driver's alarm: the one owner of the Durable Object's alarm. After each
 * write it sets the alarm at the earliest timer the clock holds, stored or in memory, or clears
 * it when none is set. It never waits for the platform inside a pass: the request goes out at
 * once, in the pass's own synchronous step, and a refusal is reported when it arrives, so the
 * next pass sets the alarm again. It counts the requests it sent, for the Run's summary.
 * The object retains each request until the platform answers it, and the alarm waits for them
 * before it returns (`background.ts`).
 *
 * It also wakes for the expiry of the Run's diagnostic log (`diagnosticLog.ts`): each request asks
 * for the earlier of the time it is given and the log's expiry.
 *
 * The object's alarm handler runs through `wake`, which first forgets the alarm that fired: the
 * platform no longer holds it. The platform may fire before the host's clock reaches the time asked
 * for, and then nothing is due yet and the same time has to be asked for again.
 *
 * Piece: host
 * Implements: none
 * I/O: the Durable Object's alarm.
 */
import { Clock, Context, Data, Effect, Layer } from "effect";
import { HostBackground } from "./background.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { HostPlatform } from "./services.ts";

class AlarmRefused extends Data.TaggedError("AlarmRefused")<{ readonly cause: unknown }> {}

export class RunAlarm extends Context.Service<
  RunAlarm,
  Readonly<{
    /** Sets the alarm at `at` or the log's expiry, whichever comes first; null for neither. */
    arm(at: number | null): Effect.Effect<void>;
    /**
     * The object's alarm fired: drops the diagnostic log if it expired, runs `due`, which handles
     * what fell due and sets the alarm again, and returns once the work in flight has settled.
     */
    wake(due: Effect.Effect<void>): Effect.Effect<void>;
    /** How many times this instance set or cleared the alarm. */
    requests(): number;
  }>
>()("runtime-core/host/RunAlarm") {
  static readonly layer = Layer.effect(
    RunAlarm,
    Effect.gen(function* () {
      const { ctx } = yield* HostPlatform;
      const log = yield* RunDiagnosticLog;
      const background = yield* HostBackground;
      // The alarm the platform holds, as this instance last asked for it; unknown after a restart
      // and once the alarm fired, so the next pass asks again.
      let armed: number | null | undefined;
      let requests = 0;

      return RunAlarm.of({
        requests: () => requests,
        arm: (timer) =>
          Effect.gen(function* () {
            const expiry = log.expiresAt();
            const next =
              timer === null ? expiry : expiry === null ? timer : Math.min(timer, expiry);
            // The platform drops a fraction of a millisecond, which would fire the alarm early.
            const at = next === null ? null : Math.ceil(next);

            if (at === armed) return;
            armed = at;
            requests += 1;
            const request = at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at);
            yield* background.awaited(
              Effect.tryPromise({
                try: () => request,
                catch: (cause) => new AlarmRefused({ cause }),
              }).pipe(
                Effect.catchTag("AlarmRefused", ({ cause }) =>
                  Effect.gen(function* () {
                    if (armed === at) armed = undefined;
                    yield* Effect.logError("The Run's alarm was refused", cause);
                  }),
                ),
              ),
            );
          }),
        // It returns once the work it, or the object's restart before it, set going has settled:
        // an alarm that returned early could let the platform drop the object mid hang-up or mid
        // delivery.
        wake: (due) =>
          Effect.gen(function* () {
            armed = undefined;
            log.expire(yield* Clock.currentTimeMillis);
            yield* due;
            yield* background.settled;
          }),
      });
    }),
  );
}
