import { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { createRuntimeHostDelivery } from "../../runtimeHostDelivery.ts";
import { deliveryCallbacks } from "../../runtimeApplicationDelivery.ts";
import { ApplicationRefused, type ApplicationMethods } from "../../shared/contracts/application.ts";
import type { RpcClient } from "../../shared/contracts/runtime.ts";
import { applicationDeliveryTarget } from "../../shared/contracts/runtimeDelivery.ts";
import type { RuntimeTerminalResult } from "../../shared/contracts/runtimeTerminalResult.ts";
import { createRuntimeTranscriptSnapshot } from "../../shared/runtimeTranscriptSnapshot.ts";
import { deliverResult, type DeliveryPlan } from "./delivery.ts";

const runId = "run-1";
const target = applicationDeliveryTarget(runId);

const snapshot = await createRuntimeTranscriptSnapshot(2, {
  turns: [
    { role: "conversationAgent", text: "<question>" },
    { role: "participant", text: "<answer>" },
  ],
});

const snapshotRef = {
  revision: snapshot.revision,
  digest: snapshot.digest,
  turnCount: snapshot.turnCount,
};

const completed: RuntimeTerminalResult = {
  runId,
  outcome: "completed",
  reason: "participant_stopped",
  liveAt: 1_000,
  endedAt: 5_000,
  transcriptSnapshot: snapshotRef,
  transcriptCompleteness: "complete",
  transcriptIncompleteReasons: [],
  runtimeUsage: { completeness: "complete", observations: [] },
};

const failedToStart: RuntimeTerminalResult = {
  runId,
  outcome: "failed_to_start",
  endedAt: 5_000,
  runtimeUsage: { completeness: "complete", observations: [] },
};

const lost: RuntimeTerminalResult = {
  runId,
  outcome: "lost",
  endedAt: 5_000,
  runtimeUsage: { completeness: "incomplete", observations: [] },
};

/** Which of the application's methods Runtime called, and with what. */
type Received = Readonly<{ method: string; body: unknown }>;

/**
 * What the application's method answers, as Runtime's typed stub receives it: a value, or a typed
 * failure.
 */
type Answer = Effect.Effect<unknown, ApplicationRefused | RpcCallError>;

/**
 * The real delivery transport over the application's typed stub, each method answering as `answer`
 * says.
 */
function transport(answer: (method: string) => Answer) {
  const received: Received[] = [];

  const receive =
    (method: string) =>
    (body: unknown): Answer =>
      Effect.suspend(() => {
        received.push({ method, body });

        return answer(method);
      });

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: the application's methods answering what a test gives them, which may break the receipt's contract Runtime classifies.
  const application = {
    confirmRun: receive("confirmRun"),
    reportReadiness: receive("reportReadiness"),
    recordTranscript: receive("recordTranscript"),
    completeRun: receive("completeRun"),
  } as RpcClient<ApplicationMethods>;

  const delivery = createRuntimeHostDelivery({
    APPLICATION_CALLBACKS: deliveryCallbacks(application),
  });

  return { delivery, received };
}

/** A call the application never answered, as the platform raised it. */
const unanswered = (cause: Error) =>
  Effect.fail(new RpcCallError({ method: "completeRun", cause }));

const plan = (result: RuntimeTerminalResult, transcript = true): DeliveryPlan => ({
  runId,
  target,
  snapshot: transcript ? snapshot : null,
  result,
});

const receipt = (status: string, storedSnapshot: typeof snapshotRef = snapshotRef) =>
  Effect.succeed({ version: 2, status, requestedMatches: true, storedSnapshot });

describe("one delivery attempt over the host's transport", () => {
  it.effect(
    "an attempt sends the transcript as a snapshot callback, then the result, and the receiver's matching receipts deliver it",
    () =>
      Effect.gen(function* () {
        const { delivery, received } = transport((method) =>
          method === "recordTranscript" ? receipt("stored") : receipt("completed"),
        );

        const outcome = yield* deliverResult(delivery, plan(completed), 4_000);

        expect({ outcome, received }).toEqual({
          outcome: { outcome: "delivered", error: null },
          received: [
            {
              method: "recordTranscript",
              body: { version: 2, type: "runtimeTranscriptUpdated", runId, snapshot },
            },
            { method: "completeRun", body: completed },
          ],
        });
      }),
  );

  it.effect(
    "a failed-start result goes alone, and the receiver's plain acknowledgement delivers it",
    () =>
      Effect.gen(function* () {
        const { delivery, received } = transport(() => Effect.succeed({ ok: true }));

        const outcome = yield* deliverResult(delivery, plan(failedToStart, false), 4_000);

        expect({ outcome, received }).toEqual({
          outcome: { outcome: "delivered", error: null },
          received: [{ method: "completeRun", body: failedToStart }],
        });
      }),
  );

  it.effect(
    "a lost result goes alone as a failed start does: the plain acknowledgement delivers it, and a receipt is refused",
    () =>
      Effect.gen(function* () {
        const acknowledged = transport(() => Effect.succeed({ ok: true }));
        const receipted = transport(() => receipt("completed"));

        expect({
          acknowledged: yield* deliverResult(acknowledged.delivery, plan(lost, false), 4_000),
          receipted: yield* deliverResult(receipted.delivery, plan(lost, false), 4_000),
          received: acknowledged.received,
        }).toEqual({
          acknowledged: { outcome: "delivered", error: null },
          receipted: { outcome: "permanent_refusal", error: "callback_completed" },
          received: [{ method: "completeRun", body: lost }],
        });
      }),
  );

  it.effect("with no delivery target nothing is sent, and delivery is blocked", () =>
    Effect.gen(function* () {
      const { delivery, received } = transport(() => receipt("completed"));

      const outcome = yield* deliverResult(delivery, { ...plan(completed), target: null }, 4_000);

      expect({ outcome, received }).toEqual({
        outcome: { outcome: "permanent_refusal", error: "missing_completion_callback" },
        received: [],
      });
    }),
  );

  it.effect.each([
    {
      answer: "the receiver's idempotent receipt",
      reply: () => receipt("idempotent"),
      outcome: "delivered",
    },
    {
      answer: "a retryable status",
      reply: () => Effect.fail(new ApplicationRefused({ status: 503 })),
      outcome: "temporary_failure",
    },
    {
      answer: "too many requests",
      reply: () => Effect.fail(new ApplicationRefused({ status: 429 })),
      outcome: "temporary_failure",
    },
    {
      answer: "a refusal",
      reply: () => Effect.fail(new ApplicationRefused({ status: 409, error: "x" })),
      outcome: "permanent_refusal",
    },
    {
      answer: "a snapshot mismatch",
      reply: () => receipt("snapshot_mismatch"),
      outcome: "permanent_refusal",
    },
    {
      answer: "a receipt for another snapshot",
      reply: () => receipt("completed", { ...snapshotRef, revision: 9 }),
      outcome: "permanent_refusal",
    },
    {
      answer: "a body that is no receipt",
      reply: () => Effect.succeed("ok"),
      outcome: "permanent_refusal",
    },
    {
      answer: "a receiver's exception",
      reply: () => unanswered(new Error("receiver failed")),
      outcome: "temporary_failure",
    },
    {
      answer: "an overloaded receiver",
      reply: () => unanswered(Object.assign(new Error("busy"), { overloaded: true })),
      outcome: "temporary_failure",
    },
    {
      answer: "a failure Cloudflare marks not retryable",
      reply: () => unanswered(Object.assign(new Error("gone"), { retryable: false })),
      outcome: "permanent_refusal",
    },
  ] satisfies ReadonlyArray<Readonly<{ answer: string; reply: () => Answer; outcome: string }>>)(
    "the result's attempt classifies $answer",
    ({ reply, outcome }) =>
      Effect.gen(function* () {
        const { delivery } = transport(reply);

        const answered = yield* deliverResult(delivery, plan(completed, false), 4_000);

        expect(answered.outcome).toBe(outcome);
      }),
  );

  it.effect(
    "an attempt the receiver never answers ends at its deadline as a temporary failure, not before",
    () =>
      Effect.gen(function* () {
        const { delivery } = transport(() => Effect.never);

        const attempt = yield* Effect.forkChild(deliverResult(delivery, plan(completed), 4_000));
        yield* TestClock.adjust(3_999);
        const early = attempt.pollUnsafe();
        yield* TestClock.adjust(1);

        expect({ early: early === undefined, outcome: yield* Fiber.join(attempt) }).toEqual({
          early: true,
          outcome: { outcome: "temporary_failure", error: "callback_timed_out" },
        });
      }),
  );
});

describe("the receipts and failures delivery reads", () => {
  it.effect.each([
    ["text alone", "stored"],
    ["a refusal", '{"ok":false}'],
    ["a receipt without its status", '{"version":2,"requestedMatches":true,"storedSnapshot":null}'],
    [
      "a status that is not text",
      '{"version":2,"status":1,"requestedMatches":true,"storedSnapshot":null}',
    ],
    [
      "a match that is not a boolean",
      '{"version":2,"status":"stored","requestedMatches":"yes","storedSnapshot":null}',
    ],
    [
      "a malformed snapshot",
      '{"version":2,"status":"stored","requestedMatches":true,"storedSnapshot":{"revision":"1","digest":"d","turnCount":1}}',
    ],
    [
      "another version",
      '{"version":3,"status":"stored","requestedMatches":true,"storedSnapshot":null}',
    ],
    ["an acknowledgement with a field of its own", '{"ok":true,"status":"stored"}'],
    [
      "a snapshot with a field of its own",
      '{"version":2,"status":"stored","requestedMatches":true,"storedSnapshot":{"revision":1,"digest":"d","turnCount":1,"turns":[]}}',
    ],
  ] satisfies ReadonlyArray<readonly [string, string]>)(
    "a receipt is refused for good when it is %s",
    ([, text]) =>
      Effect.gen(function* () {
        const answer: unknown = text === "stored" ? text : JSON.parse(text);
        const { delivery } = transport(() => Effect.succeed(answer));

        expect(yield* deliverResult(delivery, plan(completed, false), 4_000)).toEqual({
          outcome: "permanent_refusal",
          error: "callback_invalid_ack",
        });
      }),
  );

  it.effect.each([
    {
      failure: "a receiver's exception",
      cause: new Error("receiver failed"),
      outcome: { outcome: "temporary_failure", error: "callback_failed" },
    },
    {
      failure: "an overloaded receiver Cloudflare marks not retryable",
      cause: Object.assign(new Error("busy"), { overloaded: true, retryable: false }),
      outcome: { outcome: "temporary_failure", error: "callback_overloaded" },
    },
    {
      failure: "a failure Cloudflare marks not retryable",
      cause: Object.assign(new Error("gone"), { retryable: false }),
      outcome: { outcome: "permanent_refusal", error: "callback_permanent_refusal" },
    },
    {
      failure: "a retryable failure without a message",
      cause: Object.assign(new Error(""), { retryable: true }),
      outcome: { outcome: "temporary_failure", error: "callback_failed" },
    },
    {
      failure: "a thrown value that is no object",
      cause: "receiver failed",
      outcome: { outcome: "temporary_failure", error: "callback_failed" },
    },
    {
      failure: "a failure whose fields are not Cloudflare's types",
      cause: Object.assign(new Error("x"), { retryable: "no" }),
      outcome: { outcome: "temporary_failure", error: "callback_failed" },
    },
  ])(
    "a transport failure is named by Cloudflare's properties alone, never by its message, and is final only when Cloudflare says it is not retryable: $failure",
    ({ cause, outcome }) =>
      Effect.gen(function* () {
        const { delivery } = transport(() =>
          Effect.fail(new RpcCallError({ method: "completeRun", cause })),
        );

        expect(yield* deliverResult(delivery, plan(completed, false), 4_000)).toEqual(outcome);
      }),
  );
});

/**
 * Words a receiver could echo when it refuses what it was sent, a transcript's among them, which no
 * code an attempt comes to may repeat (#230).
 */
const sentinel = "SENTINEL the participant said this";

describe("what an attempt that failed comes to, whatever the receiver said", () => {
  it.effect.each([
    {
      said: "an exception whose message echoes what it refused",
      reply: () => unanswered(new Error(sentinel)),
      outcome: "temporary_failure",
      error: "callback_failed",
    },
    {
      said: "an overloaded receiver's exception",
      reply: () => unanswered(Object.assign(new Error(sentinel), { overloaded: true })),
      outcome: "temporary_failure",
      error: "callback_overloaded",
    },
    {
      said: "a final exception",
      reply: () => unanswered(Object.assign(new Error(sentinel), { retryable: false })),
      outcome: "permanent_refusal",
      error: "callback_permanent_refusal",
    },
    {
      said: "a refusal naming its own error",
      reply: () => Effect.fail(new ApplicationRefused({ status: 422, error: sentinel })),
      outcome: "permanent_refusal",
      error: "callback_http_422",
    },
    {
      said: "a receipt whose status is its own words",
      reply: () => receipt(sentinel),
      outcome: "permanent_refusal",
      error: "callback_invalid_receipt",
    },
    {
      said: "a receipt whose status is one the delivery contract's receivers answer",
      reply: () => receipt("conflict"),
      outcome: "permanent_refusal",
      error: "callback_conflict",
    },
  ] satisfies ReadonlyArray<
    Readonly<{ said: string; reply: () => Answer; outcome: string; error: string }>
  >)(
    "a result's attempt is named by one of Runtime's codes, never by the receiver's words: $said",
    ({ reply, outcome: answered, error }) =>
      Effect.gen(function* () {
        const { delivery } = transport(reply);

        const outcome = yield* deliverResult(delivery, plan(completed, false), 4_000);

        expect({ outcome, echoed: JSON.stringify(outcome).includes("SENTINEL") }).toEqual({
          outcome: { outcome: answered, error },
          echoed: false,
        });
      }),
  );

  it.effect(
    "a lost result's receipt, which no status may answer, is named by one of Runtime's codes, never by its status's words",
    () =>
      Effect.gen(function* () {
        const { delivery } = transport(() => receipt(sentinel));

        expect(yield* deliverResult(delivery, plan(lost, false), 4_000)).toEqual({
          outcome: "permanent_refusal",
          error: "callback_invalid_receipt",
        });
      }),
  );
});
