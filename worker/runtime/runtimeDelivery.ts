import { Data, Effect } from "effect";
import type { RuntimeDeliveryTarget } from "../shared/contracts/runtimeDelivery.ts";
import {
  ApplicationUnanswered,
  type ApplicationAnswer,
  type ApplicationCallback,
  type ApplicationDelivery,
  type ApplicationRefused,
} from "./applicationCallbacks.ts";

/**
 * The host refused a Start's delivery target, or a value broke its contract while it checked:
 * `message` is the host's code (`DeliveryRefused`) or the broken value's own message, and `cause`
 * says why when the application gave no answer.
 */
export class AuthorizationFailure extends Data.TaggedError("AuthorizationFailure")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** The host owns authorization and transport. Runtime owns budgets and receipt validation. */
export type RuntimeDelivery = Readonly<{
  /** Whether the target application holds the Run, bounded by `expiresAt`. */
  authorize(
    target: RuntimeDeliveryTarget,
    runId: string,
    expiresAt: number,
  ): Effect.Effect<void, AuthorizationFailure>;
  /** Delivers one of the Run's messages to the target application's `callback`. */
  deliver<Callback extends ApplicationCallback>(
    target: RuntimeDeliveryTarget | null,
    callback: Callback,
    delivery: ApplicationDelivery<Callback>,
  ): Effect.Effect<ApplicationAnswer<Callback>, ApplicationRefused | ApplicationUnanswered>;
}>;

export const unavailableRuntimeDelivery: RuntimeDelivery = {
  authorize: () =>
    Effect.fail(new AuthorizationFailure({ message: "runtime_delivery_unconfigured" })),
  deliver: () =>
    Effect.fail(new ApplicationUnanswered({ cause: new Error("runtime_delivery_unconfigured") })),
};
