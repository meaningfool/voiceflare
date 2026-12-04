import { describe, expect, it, vi } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { providerFailure, providerSuccess } from "../../runtime/providerOutcomes.ts";
import { acquireSideband, type ProviderOperationFailed } from "./sidebandAcquisition.ts";
import type { ProviderWebSocket, RealtimeDriver } from "./openaiRealtimeDriver.ts";
import type { ProviderOutcome } from "../../runtime/providerOutcomes.ts";
import { heldClock } from "./testing/heldClock.ts";
import {
  openAiDriverOver,
  realtimeTestDriver,
  type ScriptedRealtimeDriver,
} from "./testing/testDriver.ts";

/**
 * Starts the acquisition in a fiber of its own, as the host runs a driver's work for a Run;
 * interrupting the fiber disposes of the work.
 */
const begin = <A>(operation: Effect.Effect<A>) =>
  Effect.forkChild(operation, { startImmediately: true });

/** Lets native work settle on the platform's own time: a fake's promise, a body's read. */
const settleNative = TestClock.withLive(Effect.sleep(1));

/** Moves the test clock on by `ms` in 250 ms steps, letting native work settle around each. */
const advance = (ms: number) =>
  Effect.gen(function* () {
    for (let moved = 0; moved < ms; moved += 250) {
      yield* settleNative;
      yield* TestClock.adjust(Math.min(250, ms - moved));
    }

    yield* settleNative;
  });

describe("acquireSideband", () => {
  it.effect("keeps late socket release after disposal without reopening the selected runtime", () =>
    Effect.gen(function* () {
      let resolveNative: (result: ProviderOutcome<ProviderWebSocket>) => void = () => {};

      const native = new Promise<ProviderOutcome<ProviderWebSocket>>((resolve) => {
        resolveNative = resolve;
      });

      let requested: () => void = () => {};

      const started = new Promise<void>((resolve) => {
        requested = resolve;
      });

      let signal: AbortSignal | undefined;
      const retained: Promise<void>[] = [];

      const connect: ScriptedRealtimeDriver["connectSideband"] = (input) => {
        signal = input.signal;
        requested();

        return native;
      };

      const execution = yield* begin(
        failureOf(
          acquireSideband({
            callId: "rtc_disposed",
            apiKey: "controlled",
            emit: () => {},
            retainAcquisition: (task) => retained.push(task),
          }),
          connect,
        ),
      );

      yield* Effect.promise(() => started);
      yield* Fiber.interrupt(execution);
      expect(Exit.isSuccess(yield* Fiber.await(execution))).toBe(false);
      expect(signal?.aborted).toBe(true);

      const socket = {
        readyState: 1,
        accept: vi.fn(),
        send: vi.fn(),
        close: vi.fn(),
        addEventListener: vi.fn(),
      };

      resolveNative(providerSuccess(socket));
      yield* Effect.promise(() => Promise.all(retained));
      expect(socket.close.mock.calls).toEqual([[1000, "sideband_restore_no_longer_allowed"]]);
    }),
  );
  it.effect.each([
    { mode: "last_rejection", deadlineAt: 1_100 },
    { mode: "pending_later_attempt", deadlineAt: 4_000 },
  ] as const)("preserves actual native cutoff evidence ($mode)", ({ mode, deadlineAt }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      let attempts = 0;

      const fetchImpl = async () => {
        attempts += 1;

        if (attempts > 1) return await new Promise<Response>(() => {});

        return new Response("call_id_not_found", {
          status: 404,
          headers: { "x-request-id": "req_controlled_cutoff" },
        });
      };

      // The first attempt is refused; the next starts after its pause and never answers.
      const connect: ScriptedRealtimeDriver["connectSideband"] = (input) =>
        openAiDriverOver(fetchImpl).connectSideband(input);

      const result = yield* begin(
        failureOf(
          acquireSideband({
            callId: "rtc_controlled_cutoff",
            apiKey: "test",
            emit: () => {},
            retryDeadlineAt: deadlineAt,
          }),
          connect,
        ),
      );

      yield* advance(deadlineAt - 1_000);

      if (mode === "pending_later_attempt") expect(attempts).toBe(2);

      if (mode === "last_rejection")
        expect(yield* Fiber.join(result)).toEqual({
          kind: "provider_failure",
          stage: "session_setup",
          code: "sideband_call_id_not_found",
          providerStatus: 404,
          requestId: "req_controlled_cutoff",
          retryable: true,
        });
      else
        expect(yield* Fiber.join(result)).toEqual({
          kind: "provider_failure",
          stage: "session_setup",
          code: "sideband_connect_failed",
          retryable: false,
        });
    }),
  );

  it.effect.each(["upgrade", "terminal_rejection"] as const)(
    "contains late acquisition at its original cutoff before the timer runs (%s)",
    (nativeOutcome) =>
      Effect.gen(function* () {
        // The platform's time passes the cutoff before the cutoff's timer is delivered.
        const clock = heldClock(1_000);

        const socket = {
          readyState: 1,
          accept: vi.fn(),
          send: vi.fn(),
          close: vi.fn(),
          addEventListener: vi.fn(),
        };

        let finish: (result: ProviderOutcome<ProviderWebSocket>) => void = () => {};

        const pending = new Promise<ProviderOutcome<ProviderWebSocket>>((resolve) => {
          finish = resolve;
        });

        const retained: Promise<void>[] = [];
        const inputs: Parameters<ScriptedRealtimeDriver["connectSideband"]>[0][] = [];

        const connect: ScriptedRealtimeDriver["connectSideband"] = (input) => {
          inputs.push(input);

          return pending;
        };

        const result = yield* begin(
          clock.provide(
            failureOf(
              acquireSideband({
                callId: "rtc_cutoff",
                apiKey: "test",
                emit: () => {},
                retryDeadlineAt: 1_010,
                retainAcquisition: (task) => retained.push(task),
              }),
              connect,
            ),
          ),
        );

        yield* settleNative;
        expect(inputs).toHaveLength(1);
        clock.set(1_020);

        const terminalRejection = providerFailure({
          stage: "session_setup",
          code: "sideband_call_id_not_found",
          providerStatus: 404,
          retryable: true,
        });

        finish(nativeOutcome === "upgrade" ? providerSuccess(socket) : terminalRejection);
        expect(yield* Fiber.join(result)).toEqual(
          nativeOutcome === "upgrade"
            ? {
                kind: "provider_failure",
                stage: "session_setup",
                code: "sideband_connect_failed",
                retryable: true,
              }
            : {
                kind: "provider_failure",
                stage: "session_setup",
                code: "sideband_call_id_not_found",
                providerStatus: 404,
                retryable: true,
              },
        );

        if (nativeOutcome === "upgrade")
          expect(socket.close.mock.calls).toEqual([[1000, "sideband_restore_no_longer_allowed"]]);
        else expect(socket.close).not.toHaveBeenCalled();
        yield* Effect.promise(() => Promise.all(retained));
      }),
  );
});

/**
 * Expected acquisition failures are returned as their provider failure for assertions. The
 * acquisition runs on the kit's test driver, whose side connection is `connect`.
 */
function failureOf(
  acquisition: Effect.Effect<unknown, ProviderOperationFailed, RealtimeDriver>,
  connect: ScriptedRealtimeDriver["connectSideband"],
) {
  return acquisition.pipe(
    Effect.flip,
    Effect.map(({ failure }) => failure),
    Effect.orDie,
    Effect.provide(realtimeTestDriver({ connectSideband: connect })),
  );
}
