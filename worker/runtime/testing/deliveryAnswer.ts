// An application's answer to one of Runtime's deliveries, as Runtime's typed stub receives it
// (worker/runtimeApplicationDelivery.ts), for the tests of Lab's deliveries: the
// method's value, or the application's refusal with its status, its error code and the receipt it
// stored. A call the application never answered rejects with its cause, as the platform raised it.
import type { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Effect, Predicate } from "effect";

/** The fields of an application's refusal, as Lab's tagged error carries them. */
export type DeliveryRefusal = { status: number; error?: string; receipt?: unknown };

/** An application's tagged refusal, or the platform's failure to reach it. */
type Failure = (DeliveryRefusal & Readonly<{ _tag: string }>) | RpcCallError;

/** One delivery's answer: its value, or its refusal. */
export type DeliveryAnswer<Value = unknown> =
  | Readonly<{ answered: Value }>
  | Readonly<{ refused: DeliveryRefusal }>;

const unanswered = (failure: Failure): failure is RpcCallError =>
  Predicate.isTagged(failure, "RpcCallError");

/** The answer of one call through an application's typed stub. */
export function deliveryAnswer<Value>(
  call: Effect.Effect<Value, Failure>,
): Promise<DeliveryAnswer<Value>> {
  return Effect.runPromise(
    call.pipe(
      Effect.map((answered): DeliveryAnswer<Value> => ({ answered })),
      Effect.catch((failure) => {
        if (unanswered(failure)) return Effect.die(failure.cause);
        const { status, error, receipt } = failure;
        const refused: DeliveryRefusal = { status };

        if (error !== undefined) refused.error = error;

        if (receipt !== undefined) refused.receipt = receipt;

        return Effect.succeed<DeliveryAnswer<Value>>({ refused });
      }),
    ),
  );
}
