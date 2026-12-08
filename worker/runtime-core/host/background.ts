/**
 * The host's background work: what a request, a driver's event or the alarm starts and does not
 * wait for, such as a hang-up, a delivery, the alarm's own request or the side connection's
 * opening. Each task runs in a fiber of its own, and the Durable Object retains it until it settles
 * (`ctx.waitUntil`), so the platform keeps the object for it after the call that started it has
 * returned. A native task the provider's driver leaves behind, such as the release of a socket
 * whose upgrade arrived too late, is retained the same way.
 *
 * The tasks that end a Run or carry its result, its hang-ups, its deliveries and the alarm's
 * requests, are also awaited: the alarm does not return while one of them, or one it led to, is
 * in flight (`settled`). A restart forks its hang-up before the alarm wakes the object, and the
 * alarm then waits for that hang-up, the passes its answer leads to and the delivery they start.
 *
 * Piece: host
 * Implements: D26, D27
 * I/O: the Durable Object's `waitUntil`.
 */
import { Context, Effect, Fiber, Layer } from "effect";
import { HostPlatform } from "./services.ts";

export class HostBackground extends Context.Service<
  HostBackground,
  Readonly<{
    /** Runs `task` in a fiber of its own, which the object retains until it settles. */
    detach<A, E>(task: Effect.Effect<A, E>): Effect.Effect<Fiber.Fiber<A, E>>;
    /** As `detach`, and the alarm waits for it (`settled`). */
    awaited<A, E>(task: Effect.Effect<A, E>): Effect.Effect<Fiber.Fiber<A, E>>;
    /** Retains a native task until it settles. */
    retain(task: Promise<unknown>): void;
    /** Waits until no awaited task is in flight, those started while it waits included. */
    settled: Effect.Effect<void>;
  }>
>()("runtime-core/host/HostBackground") {
  static readonly layer = Layer.effect(
    HostBackground,
    Effect.gen(function* () {
      const { ctx } = yield* HostPlatform;
      const inFlight = new Set<Fiber.Fiber<unknown, unknown>>();

      const detach = <A, E>(task: Effect.Effect<A, E>) =>
        Effect.map(Effect.forkDetach(task), (fiber) => {
          ctx.waitUntil(
            new Promise<void>((resolve) => {
              fiber.addObserver(() => resolve());
            }),
          );

          return fiber;
        });

      return HostBackground.of({
        detach,
        awaited: (task) =>
          Effect.map(detach(task), (fiber) => {
            inFlight.add(fiber);
            fiber.addObserver(() => inFlight.delete(fiber));

            return fiber;
          }),
        retain: (task) => ctx.waitUntil(task),
        settled: Effect.gen(function* () {
          for (;;) {
            const awaiting = [...inFlight];

            if (awaiting.length === 0) return;
            yield* Fiber.awaitAll(awaiting);

            for (const fiber of awaiting) inFlight.delete(fiber);
          }
        }),
      });
    }),
  );
}
