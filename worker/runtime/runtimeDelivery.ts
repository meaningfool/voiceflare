import { Data, Effect } from "effect";
import type { RuntimeDeliveryTarget } from "../shared/contracts/runtimeDelivery.ts";
import {
  ApplicationUnanswered,
  type ApplicationAnswer,
  type ApplicationCallback,
  type ApplicationDelivery,
} from "./applicationCallbacks.ts";
import type { ApplicationRefused } from "../shared/contracts/application.ts";

/**
 * The host refused a Start's delivery target, or a value broke its contract while it checked:
 * `message` is the host's code (`DeliveryRefused`) or the broken value's own message, and `cause`
 * says why when the application was unavailable: it gave no answer, or refused for now.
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
