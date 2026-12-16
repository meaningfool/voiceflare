// Lab's calls to Runtime (#1328): Runtime's RPC methods for its application
// (worker/shared/contracts/runtime.ts), which Lab calls through Alchemy's typed stub over its
// binding, as any application does. No deadline crosses a call: a caller that bounds its wait does
// so here, and Runtime may still finish the operation unobserved.
import type { Mutable } from "effect/Types";
import { makeRpcStub, type RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Cause, Clock, Effect } from "effect";
import { untilDeadline } from "../shared/deadline.ts";
import {
  RuntimeRefused,
  type ApplicationRuntimeMethods,
  type RequiredStopAcknowledgement,
  type RpcClient,
  type RuntimeBinding,
} from "../shared/contracts/runtime.ts";

/**
 * Runtime's methods, as Alchemy's stub answers them: Runtime's refusal revived as
 * `RuntimeRefused`, and a call Runtime did not answer failed with `RpcCallError`.
 */
export type LabRuntimeRpc = RpcClient<ApplicationRuntimeMethods>;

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
 * call failed, failed in a way Runtime's contract does not name, or outlasted Lab's bound.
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
 * Anything else the call ended with but an interruption: a defect, or a failure Runtime's contract
 * does not name, which Alchemy's stub passes on as the bridge sent it. Runtime gave no answer Lab
 * can read, so the call counts as unanswered, logged with its full Cause, and its caller answers
 * with its typed refusal.
 */
const unexpected = <E>(cause: Cause.Cause<E>) =>
  Effect.as(
    Effect.logError("A call to Runtime ended as its contract names no answer", Cause.pretty(cause)),
    {
      kind: "unanswered",
      reason: "service_binding_fetch_failed",
    } satisfies LabRuntimeAnswer<never>,
  );

/**
 * Calls one of Runtime's methods, waiting at most until `deadlineAt` when one is given. Nothing is
 * called once the deadline has passed; a call that outlasts it counts as unanswered, and so does a
 * call that ends in a defect or a failure Runtime's contract does not name.
 */
export function callLabRuntime<Value>(
  binding: RuntimeBinding,
  operation: (runtime: LabRuntimeRpc) => Effect.Effect<Value, RuntimeRefused | RpcCallError>,
  deadlineAt?: number,
): Effect.Effect<LabRuntimeAnswer<Value>> {
  const runtime = makeRpcStub<LabRuntimeRpc>(binding, { errors: [RuntimeRefused] });

  const answer = Effect.suspend(() => operation(runtime)).pipe(
    Effect.map((value): LabRuntimeAnswer<Value> => ({ kind: "answered", value })),
    Effect.catchTags({
      RuntimeRefused: (refusal) => Effect.succeed(refused(refusal)),
      RpcCallError: (failure) => Effect.succeed(unanswered(failure)),
    }),
    Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), unexpected),
  );

  return deadlineAt === undefined
    ? answer
    : answer.pipe(
        untilDeadline(deadlineAt, () =>
          Effect.succeed<LabRuntimeAnswer<never>>({
            kind: "unanswered",
            reason: "service_binding_fetch_failed",
          }),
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
  runtime: RuntimeBinding,
  runId: string,
): Effect.Effect<RequiredStopAcknowledgement | null> =>
  Effect.gen(function* () {
    const deadlineAt = (yield* Clock.currentTimeMillis) + requiredStopAnswerLimitMs;

    const answer = yield* callLabRuntime(
      runtime,
      (methods) => methods.stopFailedStart(runId),
      deadlineAt,
    );

    // An acknowledgement that arrives as the deadline passes is not counted.
    return answer.kind === "answered" && (yield* Clock.currentTimeMillis) < deadlineAt
      ? answer.value
      : null;
  });
