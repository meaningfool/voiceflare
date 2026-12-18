import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Redacted } from "effect";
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
  it.effect.each([
    {
      mode: "last_rejection",
      deadlineAt: 1_100,
      // The cutoff comes before the next attempt's pause ends: the rejection stands.
      attempts: 1,
      failure: {
        kind: "provider_failure",
        stage: "session_setup",
        code: "sideband_call_id_not_found",
        providerStatus: 404,
        requestId: "req_controlled_cutoff",
        retryable: true,
      },
    },
    {
      mode: "pending_later_attempt",
      deadlineAt: 4_000,
      attempts: 2,
      failure: {
        kind: "provider_failure",
        stage: "session_setup",
        code: "sideband_connect_failed",
        retryable: false,
      },
    },
  ] as const)("preserves actual native cutoff evidence ($mode)", ({ deadlineAt, ...expected }) =>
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
            apiKey: Redacted.make("test"),
            emit: () => {},
            retryDeadlineAt: deadlineAt,
          }),
          connect,
        ),
      );

      yield* advance(deadlineAt - 1_000);
      const attemptsAtCutoff = attempts;

      expect({ attempts: attemptsAtCutoff, failure: yield* Fiber.join(result) }).toEqual({
        attempts: expected.attempts,
        failure: expected.failure,
      });
    }),
  );

  it.effect.each([
    {
      nativeOutcome: "upgrade",
      // The side connection that arrives late is closed, and the acquisition fails.
      failure: {
        kind: "provider_failure",
        stage: "session_setup",
        code: "sideband_connect_failed",
        retryable: true,
      },
      closes: [[1000, "sideband_restore_no_longer_allowed"]],
    },
    {
      nativeOutcome: "terminal_rejection",
      failure: {
        kind: "provider_failure",
        stage: "session_setup",
        code: "sideband_call_id_not_found",
        providerStatus: 404,
        retryable: true,
      },
      closes: [],
    },
  ] as const)(
    "contains late acquisition at its original cutoff before the timer runs ($nativeOutcome)",
    ({ nativeOutcome, ...expected }) =>
      Effect.gen(function* () {
        // The platform's time passes the cutoff before the cutoff's timer is delivered.
        const clock = heldClock(1_000);
        const closes: Array<readonly [code: number | undefined, reason: string | undefined]> = [];

        const socket: ProviderWebSocket = {
          readyState: 1,
          accept: () => undefined,
          send: () => undefined,
          close: (code, reason) => void closes.push([code, reason]),
          addEventListener: () => undefined,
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
                apiKey: Redacted.make("test"),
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
        expect(yield* Fiber.join(result)).toEqual(expected.failure);
        expect(closes).toEqual(expected.closes);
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
