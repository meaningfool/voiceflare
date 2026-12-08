/**
 * The clock driver's alarm: the one owner of the Durable Object's alarm (D26, R11). After each
 * write it sets the alarm at the earliest timer the clock holds, stored or in memory, or clears
 * it when none is set. It never waits for the platform inside a pass: the request goes out at
 * once, in the pass's own synchronous step, and a refusal is reported when it arrives, so the
 * next pass sets the alarm again. It counts the requests it sent, for the Run's summary (D13).
 * The object retains each request until the platform answers it, and the alarm waits for them
 * before it returns (`background.ts`).
 *
 * It also wakes for the expiry of the Run's diagnostic log (`diagnosticLog.ts`): each request asks
 * for the earlier of the time it is given and the log's expiry.
 *
 * Piece: host
 * Implements: D26, R11
 * I/O: the Durable Object's alarm.
 */
import { Context, Data, Effect, Layer } from "effect";
import { HostBackground } from "./background.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { HostPlatform } from "./services.ts";

class AlarmRefused extends Data.TaggedError("AlarmRefused")<{ readonly cause: unknown }> {}

export class RunAlarm extends Context.Service<
  RunAlarm,
  Readonly<{
    /** Sets the alarm at `at` or the log's expiry, whichever comes first; null for neither. */
    arm(at: number | null): Effect.Effect<void>;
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
      // What this instance last asked for; unknown after a restart, so the first pass asks again.
      let armed: number | null | undefined;
      let requests = 0;

      return RunAlarm.of({
        requests: () => requests,
        arm: (timer) =>
          Effect.gen(function* () {
            const expiry = log.expiresAt();
            const at = timer === null ? expiry : expiry === null ? timer : Math.min(timer, expiry);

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
      });
    }),
  );
}
