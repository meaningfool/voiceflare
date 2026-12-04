// Lab's calls to Runtime (#1328): Runtime's RPC methods for Lab (worker/shared/contracts/runtime.ts),
// which Lab calls through Alchemy's typed stub over its binding. No deadline crosses a call: a
// caller that bounds its wait does so here, and Runtime may still finish the operation unobserved.
import type { Mutable } from "effect/Types";
import { makeRpcStub, type RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Clock, Effect } from "effect";
import { untilDeadline } from "../shared/deadline.ts";
import {
  RuntimeRefused,
  type LabRuntimeBinding,
  type LabRuntimeMethods,
  type RequiredStopAcknowledgement,
  type RpcClient,
} from "../shared/contracts/runtime.ts";

/**
 * Runtime's methods for Lab, as Alchemy's stub answers them: Runtime's refusal revived as
 * `RuntimeRefused`, and a call Runtime did not answer failed with `RpcCallError`.
 */
export type LabRuntimeRpc = RpcClient<LabRuntimeMethods>;

/** Runtime's refusal of one call: the status and error code it answers, and what else it named. */
export type LabRuntimeRefusal = Readonly<{
  status: number;
  error?: string;
  detail?: string;
  acceptance?: "accepted" | "not_accepted" | "unresolved";
  runId?: string;
  exchangeId?: string;
}>;

/**
 * Why Runtime gave no answer: its binding refused the call as a Worker it cannot reach, or the
 * call failed or outlasted Lab's bound.
 */
export type LabRuntimeUnanswered = "service_binding_unavailable" | "service_binding_fetch_failed";

/** Runtime's answer to one call: the method's value, its refusal, or no answer. */
export type LabRuntimeAnswer<Value> =
  | Readonly<{ kind: "answered"; value: Value }>
  | Readonly<{ kind: "refused"; refusal: LabRuntimeRefusal }>
  | Readonly<{ kind: "unanswered"; reason: LabRuntimeUnanswered }>;

/** Runtime's refusal, with its fields. */
function refused({ status, error, detail, acceptance, runId, exchangeId }: RuntimeRefused) {
  const refusal: Mutable<LabRuntimeRefusal> = { status };

  if (error !== undefined) refusal.error = error;

  if (detail !== undefined) refusal.detail = detail;

  if (acceptance !== undefined) refusal.acceptance = acceptance;

  if (runId !== undefined) refusal.runId = runId;

  if (exchangeId !== undefined) refusal.exchangeId = exchangeId;

  return { kind: "refused", refusal } satisfies LabRuntimeAnswer<never>;
}

/**
 * A call Runtime did not answer. A binding whose Worker is not running locally fails naming that
 * Worker as not found or not connected.
 */
function unanswered({ cause }: RpcCallError): LabRuntimeAnswer<never> {
  const message = cause instanceof Error ? cause.message.toLowerCase() : "";

  return {
    kind: "unanswered",
    reason:
      message.includes("worker") &&
      (message.includes("not found") || message.includes("not connected"))
        ? "service_binding_unavailable"
        : "service_binding_fetch_failed",
  };
}

/**
 * Calls one of Runtime's methods, waiting at most until `deadlineAt` when one is given. Nothing is
 * called once the deadline has passed; a call that outlasts it counts as unanswered.
 */
export function callLabRuntime<Value>(
  binding: LabRuntimeBinding,
  operation: (runtime: LabRuntimeRpc) => Effect.Effect<Value, RuntimeRefused | RpcCallError>,
  deadlineAt?: number,
): Promise<LabRuntimeAnswer<Value>> {
  const runtime = makeRpcStub<LabRuntimeRpc>(binding, { errors: [RuntimeRefused] });

  const answer = Effect.suspend(() => operation(runtime)).pipe(
    Effect.map((value): LabRuntimeAnswer<Value> => ({ kind: "answered", value })),
    Effect.catchTags({
      RuntimeRefused: (refusal) => Effect.succeed(refused(refusal)),
      RpcCallError: (failure) => Effect.succeed(unanswered(failure)),
    }),
  );

  return Effect.runPromise(
    deadlineAt === undefined
      ? answer
      : answer.pipe(
          untilDeadline(deadlineAt, () =>
            Effect.succeed<LabRuntimeAnswer<never>>({
              kind: "unanswered",
              reason: "service_binding_fetch_failed",
            }),
          ),
        ),
  );
}

/** How long the startup deadline waits for one required stop's acknowledgement. */
const requiredStopAnswerLimitMs = 4_000;

/**
 * Stops a Run whose start Lab decided failed. The startup deadline schedules retries; this makes
 * one attempt, bounded by its own limit, and answers null without an acknowledgement.
 */
export const requestLabRequiredStop = (
  runtime: LabRuntimeBinding,
  runId: string,
): Effect.Effect<RequiredStopAcknowledgement | null> =>
  Effect.gen(function* () {
    const deadlineAt = (yield* Clock.currentTimeMillis) + requiredStopAnswerLimitMs;

    const answer = yield* Effect.promise(() =>
      callLabRuntime(runtime, (methods) => methods.stopFailedStart(runId), deadlineAt),
    );

    // An acknowledgement that arrives as the deadline passes is not counted.
    return answer.kind === "answered" && (yield* Clock.currentTimeMillis) < deadlineAt
      ? answer.value
      : null;
  });
