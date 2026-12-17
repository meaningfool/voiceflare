import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { createRuntimeHostDelivery } from "../runtimeHostDelivery.ts";
import { ApplicationRefused } from "../shared/contracts/application.ts";
import {
  applicationDeliveryTarget,
  decodeRetainedDeliveryTarget,
} from "../shared/contracts/runtimeDelivery.ts";
import type { RuntimeTerminalResult } from "../shared/contracts/runtimeTerminalResult.ts";
import {
  runtimeTranscriptUpdatedCallbackType,
  type RuntimeTranscriptUpdatedCallback,
} from "../shared/runtimeControllerCallback.ts";
import {
  ApplicationUnanswered,
  type ApplicationCallback,
  type ApplicationCallbacks,
} from "./applicationCallbacks.ts";

/** The target Runtime gives a Start of `run_a` for its one bound application. */
const target = applicationDeliveryTarget("run_a");

/** How an application answers a Run's admission. */
type Admit = ApplicationCallbacks["confirmRun"];

/** An application's delivery, by its callback and the Run it is for. */
type Received = Readonly<{ name: ApplicationCallback; runId: string }>;

/**
 * An application that admits every Run and acknowledges every delivery, and keeps the Runs it was
 * asked to admit and the deliveries it received, in order. A test may answer the next admission,
 * or every admission from then on, another way.
 */
function application() {
  const admissions: string[] = [];
  const received: Received[] = [];
  const nextAdmissions: Admit[] = [];
  let admit: Admit = (runId) => Effect.succeed({ runId, authorized: true as const });

  const callbacks: ApplicationCallbacks = {
    confirmRun: (runId) => {
      admissions.push(runId);

      return (nextAdmissions.shift() ?? admit)(runId);
    },
    reportReadiness: ({ runId }) => {
      received.push({ name: "reportReadiness", runId });

      return Effect.succeed({
        runId,
        disposition: "succeeded",
        decidedAt: 1,
        reason: "readiness_confirmed",
        stopRequired: false,
      });
    },
    recordTranscript: ({ runId, snapshot: { revision, digest, turnCount } }) => {
      received.push({ name: "recordTranscript", runId });

      return Effect.succeed({
        version: 2,
        status: "stored",
        storedSnapshot: { revision, digest, turnCount },
        requestedMatches: true,
      });
    },
    completeRun: ({ runId }) => {
      received.push({ name: "completeRun", runId });

      return Effect.succeed({ ok: true });
    },
  };

  return {
    callbacks,
    /** The Runs the application was asked to admit, in order. */
    admissions: () => [...admissions],
    /** The deliveries the application received, in order. */
    calls: () => [...received],
    /** Answers the next admission with `answer`, once. */
    answerNext: (answer: Admit) => void nextAdmissions.push(answer),
    /** Answers every admission from now on with `answer`. */
    answerAll: (answer: Admit) => {
      admit = answer;
    },
  };
}

/** A Runtime's delivery to its one bound application. */
function fixture() {
  const app = application();

  return { app, delivery: createRuntimeHostDelivery({ APPLICATION_CALLBACKS: app.callbacks }) };
}

const readiness = (runId: string) => ({ runId, liveAt: 1 });

const transcript = (runId: string): RuntimeTranscriptUpdatedCallback => ({
  version: 2,
  type: runtimeTranscriptUpdatedCallbackType,
  runId,
  snapshot: { revision: 0, digest: "digest", turnCount: 0, transcript: { turns: [] } },
});

const result = (runId: string): RuntimeTerminalResult => ({
  runId,
  outcome: "failed_to_start",
  endedAt: 1,
  runtimeUsage: { completeness: "complete", observations: [] },
});

/**
 * The Run's startup expiry these tests admit it by: 30 s on the test clock, which starts at 0 and
 * moves only when a test moves it.
 */
const expiresAt = 30_000;

/** Why a delivery reached no application: the code its failure names. */
const unansweredCode = <Answer>(
  delivery: Effect.Effect<Answer, ApplicationRefused | ApplicationUnanswered>,
) =>
  Effect.map(Effect.flip(delivery), (failure) =>
    failure instanceof ApplicationUnanswered && failure.cause instanceof Error
      ? failure.cause.message
      : failure,
  );

/**
 * What authorization failed with, a refusal or a defect: its code and the failure it gives as its
 * cause; null when it admitted the Run.
 */
const refusalOf = (authorization: Effect.Effect<void, Error>) =>
  Effect.map(Effect.exit(authorization), (exit) => {
    if (Exit.isSuccess(exit)) return null;
    const caught = Cause.squash(exit.cause);

    return caught instanceof Error
      ? {
          code: caught.message,
          cause: caught.cause instanceof Error ? caught.cause.message : caught.cause,
        }
      : { code: caught };
  });

describe("host-owned Runtime delivery targets", () => {
  it.effect.each(["application", "lab", "test"] as const)(
    "admits and calls each named callback of the one bound application, for a stored target naming %s",
    (integration) =>
      Effect.gen(function* () {
        const f = fixture();

        // A target the host stored, Runtime's own or one an earlier version stored for Lab:
        // Runtime serves one application, so the integration chooses none.
        const selection = decodeRetainedDeliveryTarget(
          JSON.stringify({ integration, context: { runId: "run_a" } }),
        );

        yield* f.delivery.authorize(selection, "run_a", expiresAt);
        yield* f.delivery.deliver(selection, "reportReadiness", readiness("run_a"));
        yield* f.delivery.deliver(selection, "recordTranscript", transcript("run_a"));
        yield* f.delivery.deliver(selection, "completeRun", result("run_a"));
        expect(f.app.admissions()).toEqual(["run_a"]);
        expect(f.app.calls()).toEqual([
          { name: "reportReadiness", runId: "run_a" },
          { name: "recordTranscript", runId: "run_a" },
          { name: "completeRun", runId: "run_a" },
        ]);
      }),
  );

  it("gives each Start the target of the one bound application, with its run id as context", () => {
    expect(applicationDeliveryTarget("run_a")).toEqual({
      integration: "application",
      context: { runId: "run_a" },
    });
  });

  it.effect.each([
    { integration: "application", context: {} },
    { integration: "application", context: { runId: 42 } },
    { integration: "application", context: { runId: "run_b" } },
    { integration: "application", context: { runId: "run_a", extra: true } },
    { integration: "lab", context: { runId: { id: "run_a" } } },
  ])("refuses invalid or mismatched context before calling the application: %j", (candidate) =>
    Effect.gen(function* () {
      const f = fixture();
      expect(yield* refusalOf(f.delivery.authorize(candidate, "run_a", expiresAt))).not.toBeNull();
      expect(f.app.admissions()).toEqual([]);
      expect(f.app.calls()).toEqual([]);
    }),
  );

  it.effect("refuses an inherited context runId at the actual host decoder", () =>
    Effect.gen(function* () {
      const f = fixture();
      const context = {};
      Object.setPrototypeOf(context, { runId: "run_a" });
      expect(
        yield* refusalOf(
          f.delivery.authorize({ integration: "application", context }, "run_a", expiresAt),
        ),
      ).not.toBeNull();
      expect(f.app.admissions()).toEqual([]);
    }),
  );

  it("rejects missing, mistyped and extra properties of a retained target", () => {
    for (const json of [
      '{"context":{}}',
      '{"integration":42,"context":{}}',
      '{"integration":"application","context":null,"extra":true}',
    ])
      expect(() => decodeRetainedDeliveryTarget(json)).toThrow();
  });

  it.effect("refuses a delivery for another Run without calling the application", () =>
    Effect.gen(function* () {
      const f = fixture();
      expect(
        yield* unansweredCode(f.delivery.deliver(target, "completeRun", result("run_b"))),
      ).toBe("runtime_delivery_run_mismatch");
      expect(f.app.calls()).toEqual([]);
    }),
  );

  it.effect("keeps a contradictory admission reply and original expiry from accepting a Run", () =>
    Effect.gen(function* () {
      const f = fixture();
      f.app.answerNext(() => Effect.succeed({ runId: "run_b", authorized: true as const }));
      expect(yield* refusalOf(f.delivery.authorize(target, "run_a", expiresAt))).toMatchObject({
        code: "runtime_delivery_run_mismatch",
      });
      // An expiry the clock has reached: the application is not asked again.
      expect(yield* refusalOf(f.delivery.authorize(target, "run_a", 0))).toMatchObject({
        code: "runtime_delivery_admission_expired",
      });
      expect(f.app.admissions()).toEqual(["run_a"]);
    }),
  );

  it.effect.each([
    {},
    { runId: "run_a", authorized: false },
    { runId: "run_a", authorized: { yes: true } },
    { runId: 42, authorized: true },
    { runId: "run_a", authorized: true, extra: true },
  ])("refuses an invalid admission receipt before accepting setup: %j", (receipt) =>
    Effect.gen(function* () {
      const f = fixture();
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: an answer that breaks the admission's contract, which the host decodes.
      f.app.answerNext(() => Effect.succeed(receipt as never));
      expect(yield* refusalOf(f.delivery.authorize(target, "run_a", expiresAt))).not.toBeNull();
      expect(f.app.calls()).toEqual([]);
    }),
  );

  it.effect("refuses a delivery as unconfigured on a Runtime that binds no application", () =>
    Effect.gen(function* () {
      const delivery = createRuntimeHostDelivery({});
      expect(yield* refusalOf(delivery.authorize(target, "run_a", expiresAt))).toMatchObject({
        code: "runtime_delivery_unconfigured",
      });
      expect(yield* unansweredCode(delivery.deliver(target, "completeRun", result("run_a")))).toBe(
        "runtime_delivery_unconfigured",
      );
      expect(yield* unansweredCode(delivery.deliver(null, "completeRun", result("run_a")))).toBe(
        "runtime_delivery_unconfigured",
      );
    }),
  );

  /**
   * An admission the application did not answer, an RPC error such as a local binding's gap while
   * the application restarts its worker, is tried once more within the same bound (#1243), as is a
   * refusal with a temporary status (408, 429, 5xx). Admitted by neither, or not within the bound,
   * the application is unavailable; any other answer is never retried.
   */
  describe("an unanswered or temporarily refused admission", () => {
    const lost = () =>
      Effect.fail(
        new ApplicationUnanswered({ cause: new Error('Worker "voiceflare-lab" not found.') }),
      );

    /**
     * Starts `authorization` and moves the test clock on by `elapsedMs`: what it failed with,
     * null once it admitted the Run, or "waiting" while it still waits.
     */
    const after = (authorization: Effect.Effect<void, Error>, elapsedMs: number) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(refusalOf(authorization), {
          startImmediately: true,
        });

        yield* TestClock.adjust(elapsedMs);
        const outcome = fiber.pollUnsafe();

        return outcome === undefined ? "waiting" : yield* outcome;
      });

    it.effect("is retried once, and an answer to the retry admits the Run", () =>
      Effect.gen(function* () {
        const f = fixture();
        f.app.answerNext(lost);
        expect(yield* after(f.delivery.authorize(target, "run_a", expiresAt), 4_000)).toBeNull();
        expect(f.app.admissions()).toEqual(["run_a", "run_a"]);
      }),
    );

    it.effect("unanswered twice, is unavailable with the last failure as its cause", () =>
      Effect.gen(function* () {
        const f = fixture();
        f.app.answerAll(lost);
        expect(yield* after(f.delivery.authorize(target, "run_a", expiresAt), 4_000)).toEqual({
          code: "runtime_delivery_unavailable",
          cause: 'Worker "voiceflare-lab" not found.',
        });
        expect(f.app.admissions()).toEqual(["run_a", "run_a"]);
      }),
    );

    it.effect("unanswered within its bound, is unavailable at the bound, with no retry", () =>
      Effect.gen(function* () {
        const f = fixture();
        f.app.answerAll(() => Effect.never);

        const fiber = yield* Effect.forkChild(
          refusalOf(f.delivery.authorize(target, "run_a", 100)),
          { startImmediately: true },
        );

        yield* TestClock.adjust(99);
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        expect(yield* Fiber.join(fiber)).toEqual({
          code: "runtime_delivery_unavailable",
          cause: "runtime_delivery_admission_timeout",
        });
        expect(f.app.admissions()).toEqual(["run_a"]);
      }),
    );

    it.effect(
      "starts no retry its pause would leave no time for, and the first failure stands at once",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          f.app.answerAll(lost);

          // The clock does not move: the failure stands without waiting.
          expect(yield* after(f.delivery.authorize(target, "run_a", 100), 0)).toEqual({
            code: "runtime_delivery_unavailable",
            cause: 'Worker "voiceflare-lab" not found.',
          });
          expect(f.app.admissions()).toEqual(["run_a"]);
        }),
    );

    it.effect(
      "is told apart from a permanent refusal the application answered, which is never retried",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          f.app.answerAll(() => Effect.fail(new ApplicationRefused({ status: 403 })));
          expect(yield* refusalOf(f.delivery.authorize(target, "run_a", expiresAt))).toMatchObject({
            code: "runtime_delivery_unauthorized",
          });
          expect(f.app.admissions()).toEqual(["run_a"]);
        }),
    );

    it.effect.each([408, 429, 503])(
      "refused with temporary status %i, is retried once, and an admission of the retry admits the Run",
      (status) =>
        Effect.gen(function* () {
          const f = fixture();
          f.app.answerNext(() => Effect.fail(new ApplicationRefused({ status })));
          expect(yield* after(f.delivery.authorize(target, "run_a", expiresAt), 4_000)).toBeNull();
          expect(f.app.admissions()).toEqual(["run_a", "run_a"]);
        }),
    );

    it.effect(
      "refused with a temporary status twice, is unavailable with the refusal as its cause",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          f.app.answerNext(() => Effect.fail(new ApplicationRefused({ status: 503 })));
          f.app.answerNext(() =>
            Effect.fail(new ApplicationRefused({ status: 503, error: "storage_unavailable" })),
          );

          const fiber = yield* Effect.forkChild(
            Effect.flip(f.delivery.authorize(target, "run_a", expiresAt)),
            { startImmediately: true },
          );

          yield* TestClock.adjust(4_000);
          const failure = yield* Fiber.join(fiber);
          // The record's reason names the status; the refusal itself is kept as its cause.
          expect(failure.message).toBe("runtime_delivery_unavailable");
          const cause = failure.cause instanceof Error ? failure.cause : null;
          expect(cause?.message).toBe("application_refused_503");
          expect(cause?.cause).toBeInstanceOf(ApplicationRefused);
          expect(cause?.cause).toMatchObject({ status: 503, error: "storage_unavailable" });
          expect(f.app.admissions()).toEqual(["run_a", "run_a"]);
        }),
    );

    it.effect(
      "refused with a temporary status when its pause would leave no time, starts no retry",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          f.app.answerAll(() => Effect.fail(new ApplicationRefused({ status: 503 })));

          // The clock does not move: the refusal stands without waiting.
          expect(yield* after(f.delivery.authorize(target, "run_a", 100), 0)).toMatchObject({
            code: "runtime_delivery_unavailable",
          });
          expect(f.app.admissions()).toEqual(["run_a"]);
        }),
    );

    it.effect.each([400, 401, 404, 409])(
      "refused with permanent status %i, is unauthorized after one call",
      (status) =>
        Effect.gen(function* () {
          const f = fixture();
          f.app.answerAll(() => Effect.fail(new ApplicationRefused({ status })));
          expect(
            yield* after(f.delivery.authorize(target, "run_a", expiresAt), 4_000),
          ).toMatchObject({
            code: "runtime_delivery_unauthorized",
          });
          expect(f.app.admissions()).toEqual(["run_a"]);
        }),
    );

    it.effect(
      "is told apart from an answer that breaks the receipt, which stays a defect and is never retried",
      () =>
        Effect.gen(function* () {
          const f = fixture();
          f.app.answerAll(() =>
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: an answer that breaks the admission's contract, which the host decodes.
            Effect.succeed({ authorized: true } as never),
          );
          expect(
            yield* refusalOf(f.delivery.authorize(target, "run_a", expiresAt)),
          ).not.toMatchObject({ code: "runtime_delivery_unavailable" });
          expect(f.app.admissions()).toEqual(["run_a"]);
        }),
    );
  });
});
