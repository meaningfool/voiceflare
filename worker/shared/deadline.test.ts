import { describe, expect, it } from "@effect/vitest";
import { Clock, Data, Duration, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { callUntilDeadline, remainingUntil, sleepUntil, untilDeadline } from "./deadline.ts";

class TransportFailure extends Data.TaggedError("TransportFailure")<{ readonly cause: unknown }> {}

class Timeout extends Data.TaggedError("Timeout") {}

function call<A>(deadlineAt: number, operation: (signal: AbortSignal) => Promise<A>) {
  return callUntilDeadline({
    deadlineAt,
    operation,
    onTransportFailure: (cause) => new TransportFailure({ cause }),
    onTimeout: () => new Timeout(),
  });
}

describe("remainingUntil", () => {
  it.effect(
    "leaves the time to the deadline in whole milliseconds, rounded up, and none once it is reached",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);

        const remaining = [
          yield* remainingUntil(1_250),
          yield* remainingUntil(1_000.4),
          yield* remainingUntil(1_000),
          yield* remainingUntil(400),
        ];

        expect(remaining).toEqual([250, 1, 0, 0]);
      }),
  );
});

describe("untilDeadline", () => {
  it.effect("starts nothing at a passed deadline and takes the deadline's outcome at once", () =>
    Effect.gen(function* () {
      const started: string[] = [];
      yield* TestClock.setTime(1_000);

      const outcome = yield* Effect.sync(() => started.push("operation")).pipe(
        Effect.as("completed"),
        untilDeadline(1_000, () => Effect.succeed("deadline")),
      );

      expect({ outcome, started }).toEqual({ outcome: "deadline", started: [] });
    }),
  );

  it.effect(
    "interrupts the operation when the deadline is reached, not a millisecond earlier",
    () =>
      Effect.gen(function* () {
        const interrupted: number[] = [];

        const fiber = yield* Effect.forkChild(
          Effect.never.pipe(
            Effect.onInterrupt(() => Effect.sync(() => interrupted.push(1))),
            untilDeadline(500, () => Effect.succeed("deadline")),
          ),
          { startImmediately: true },
        );

        yield* TestClock.adjust(499);
        const beforeDeadline = interrupted.length;
        yield* TestClock.adjust(1);
        const exit = yield* Fiber.await(fiber);

        expect({ beforeDeadline, afterDeadline: interrupted.length, exit }).toEqual({
          beforeDeadline: 0,
          afterDeadline: 1,
          exit: Exit.succeed("deadline"),
        });
      }),
  );

  it.effect("keeps the operation's own outcome when it ends before the deadline", () =>
    Effect.gen(function* () {
      const outcome = yield* Effect.succeed("completed").pipe(
        untilDeadline(500, () => Effect.succeed("deadline")),
      );

      expect(outcome).toBe("completed");
    }),
  );
});

describe("sleepUntil", () => {
  it.effect("resumes at the deadline, and at once when it has passed", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(sleepUntil(300), { startImmediately: true });
      yield* TestClock.adjust(299);
      const beforeDeadline = fiber.pollUnsafe() !== undefined;
      yield* TestClock.adjust(1);
      yield* Fiber.join(fiber);
      const passed = yield* Effect.exit(sleepUntil(0));

      expect({ beforeDeadline, passed }).toEqual({ beforeDeadline: false, passed: Exit.void });
    }),
  );

  it.effect("resumes only once the Clock reaches the deadline, though its timer wakes early", () =>
    Effect.gen(function* () {
      // A Clock whose timers fire a millisecond before it reaches their time, as Node's can.
      let now = 0;
      const nanos = () => BigInt(now) * 1_000_000n;

      const earlyWaking: Clock.Clock = {
        currentTimeMillisUnsafe: () => now,
        currentTimeMillis: Effect.sync(() => now),
        currentTimeNanosUnsafe: nanos,
        currentTimeNanos: Effect.sync(nanos),
        monotonicTimeNanosUnsafe: nanos,
        monotonicTimeNanos: Effect.sync(nanos),
        sleep: (duration) =>
          Effect.sync(() => {
            now += Math.max(1, Duration.toMillis(duration) - 1);
          }),
      };

      const resumedAt = yield* sleepUntil(300).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.provideService(Clock.Clock, earlyWaking),
      );

      expect(resumedAt).toBe(300);
    }),
  );
});

describe("callUntilDeadline", () => {
  it.effect("dispatches nothing once the deadline has passed", () =>
    Effect.gen(function* () {
      const dispatched: AbortSignal[] = [];
      yield* TestClock.setTime(1_000);

      const exit = yield* Effect.exit(
        call(1_000, async (signal) => {
          dispatched.push(signal);

          return "sent";
        }),
      );

      expect(exit).toEqual(Exit.fail(new Timeout()));
      expect(dispatched).toEqual([]);
    }),
  );

  it.effect("aborts the native call and fails with the timeout at the deadline", () =>
    Effect.gen(function* () {
      const signals: AbortSignal[] = [];

      const fiber = yield* Effect.forkChild(
        call(500, (signal) => {
          signals.push(signal);

          return new Promise<never>(() => undefined);
        }),
        { startImmediately: true },
      );

      yield* TestClock.adjust(499);
      const beforeDeadline = signals.map((signal) => signal.aborted);
      yield* TestClock.adjust(1);
      const exit = yield* Fiber.await(fiber);

      expect({
        beforeDeadline,
        afterDeadline: signals.map((signal) => signal.aborted),
        exit,
      }).toEqual({
        beforeDeadline: [false],
        afterDeadline: [true],
        exit: Exit.fail(new Timeout()),
      });
    }),
  );

  it.effect("aborts the native call when its caller is interrupted", () =>
    Effect.gen(function* () {
      const signals: AbortSignal[] = [];

      const fiber = yield* Effect.forkChild(
        call(500, (signal) => {
          signals.push(signal);

          return new Promise<never>(() => undefined);
        }),
        { startImmediately: true },
      );

      yield* Fiber.interrupt(fiber);

      expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    }),
  );

  it.effect(
    "leaves a completed call's signal open and maps a rejection to the transport failure",
    () =>
      Effect.gen(function* () {
        const cause = new Error("connection_reset");
        const signals: AbortSignal[] = [];

        const success = yield* call(500, async (signal) => {
          signals.push(signal);

          return "stream";
        });

        const failure = yield* Effect.exit(call(500, () => Promise.reject(cause)));

        expect({ success, open: signals.map((signal) => !signal.aborted), failure }).toEqual({
          success: "stream",
          open: [true],
          failure: Exit.fail(new TransportFailure({ cause })),
        });
      }),
  );
});
