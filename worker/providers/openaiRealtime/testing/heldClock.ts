// A Clock for tests whose platform time passes a deadline before its timer is delivered: the time
// moves only when the test sets it, and no timer ever fires, so the code under test can see the
// passed deadline only by reading the Clock.
import { Clock, Effect } from "effect";

/** A Clock at `start` ms, which `set` moves; its sleeps never end. */
export function heldClock(start: number) {
  let now = start;
  const nanos = () => BigInt(now) * 1_000_000n;

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: () => Effect.never,
  };

  return {
    /** Runs `effect` on this Clock. */
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, Clock.Clock, clock),
    set: (at: number) => {
      now = at;
    },
  };
}
