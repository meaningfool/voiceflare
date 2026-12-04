import { Clock, Data, Effect, Schema } from "effect";
import type { RuntimeDeliveryTarget } from "./shared/contracts/runtimeDelivery.ts";
import { AuthorizationFailure, type RuntimeDelivery } from "./runtime/runtimeDelivery.ts";
import { remainingUntil, sleepUntil, untilDeadline } from "./shared/deadline.ts";
import {
  ApplicationUnanswered,
  type ApplicationAnswer,
  type ApplicationCallback,
  type ApplicationCallbacks,
  type ApplicationDelivery,
  type ApplicationRefused,
} from "./runtime/applicationCallbacks.ts";

class AdmissionTimedOut extends Data.TaggedError("AdmissionTimedOut") {}

/** The admission's bound: the Run's startup expiry, and at most this long. */
const admissionBoundMs = 4_000;

/**
 * The pause before the one retry of an unanswered admission, within the same bound (#1243): long
 * enough to outlast the application binding's brief gap while a local Lab restarts its worker.
 */
const admissionRetryPauseMs = 250;

/**
 * An object's own fields, copied: an inherited field is not part of the copy, so it never
 * satisfies the contract the copy is then decoded with.
 */
const OwnFields = Schema.Record(Schema.String, Schema.Unknown);

/** Every application's delivery context is the Run it allocated: its own run id, and nothing else. */
const decodeDeliveryContext = Schema.decodeUnknownEffect(
  OwnFields.pipe(Schema.decodeTo(Schema.Struct({ runId: Schema.NonEmptyString }))),
  { onExcessProperty: "error" },
);

/** The application's admission of the Run: the run id it holds, authorized, and nothing else. */
const decodeAdmissionReceipt = Schema.decodeUnknownEffect(
  Schema.Struct({ runId: Schema.NonEmptyString, authorized: Schema.Literal(true) }),
  { onExcessProperty: "error" },
);

/**
 * The Run controller's environment names each application it delivers to as
 * `<APPLICATION>_CALLBACK_WORKER`: the application's callbacks over its RPC methods, which
 * Runtime's entry gives its Run controller (worker/runtimeHost.ts). A Start names that
 * application in lower case as its delivery target's integration.
 */
export type ApplicationBindings = Readonly<{
  [Name in `${string}_CALLBACK_WORKER`]?: ApplicationCallbacks;
}>;

const applicationBindingName = /^([A-Z][A-Z0-9]*)_CALLBACK_WORKER$/;

/** The applications the configuration binds, by the integration a Start names. */
function configuredApplications(
  env: ApplicationBindings,
): ReadonlyMap<string, ApplicationCallbacks> {
  const applications = new Map<string, ApplicationCallbacks>();

  for (const [name, callbacks] of Object.entries(env)) {
    if (!applicationBindingName.test(name) || callbacks === undefined) continue;
    applications.set(name.slice(0, -"_CALLBACK_WORKER".length).toLowerCase(), callbacks);
  }

  return applications;
}

/** A delivery that reached no application, for the reason `code` names. */
const unaddressed = (code: string) =>
  Effect.fail(new ApplicationUnanswered({ cause: new Error(code) }));

/** The host's refusal, by its code. */
const refused = (code: string) => Effect.fail(new AuthorizationFailure({ message: code }));

/** A value that broke its contract, as the defect it is: its own message, and itself as cause. */
const broken = (error: Schema.SchemaError) =>
  new AuthorizationFailure({ message: error.message, cause: error });

export function createRuntimeHostDelivery(env: ApplicationBindings): RuntimeDelivery {
  const applications = configuredApplications(env);

  /** The target's application and the Run its context names; a defect for a malformed context. */
  const select = (target: RuntimeDeliveryTarget) =>
    Effect.suspend(() => {
      const callbacks = applications.get(target.integration);

      if (callbacks === undefined) return refused("runtime_delivery_unconfigured");

      return decodeDeliveryContext(target.context).pipe(
        Effect.map(({ runId }) => ({ runId, callbacks })),
        Effect.mapError(broken),
      );
    });

  return {
    /**
     * Asks the application whether it holds the Run, read-only, bounded by the Run's startup
     * expiry and by 4 s. A refusal names its code; an answer that breaks the receipt's contract
     * fails with its decode error, which the host treats as a defect. A call the application did
     * not answer is tried once more after a short pause within the same bound; answered by
     * neither, or not within the bound, the application is unavailable
     * (`runtime_delivery_unavailable`, #1243), with the last failure as the error's cause.
     */
    authorize: (target, runId, expiresAt) =>
      Effect.gen(function* () {
        const selected = yield* select(target);

        if (selected.runId !== runId) return yield* refused("runtime_delivery_run_mismatch");

        const deadlineAt = Math.min(expiresAt, (yield* Clock.currentTimeMillis) + admissionBoundMs);

        if ((yield* remainingUntil(deadlineAt)) === 0)
          return yield* refused("runtime_delivery_admission_expired");

        // Each attempt is a call of its own: a retry calls the application again.
        const attempt = Effect.suspend(() => selected.callbacks.confirmRun(runId)).pipe(
          Effect.catchTag("ApplicationRefused", () => refused("runtime_delivery_unauthorized")),
          Effect.flatMap((admission) => Effect.mapError(decodeAdmissionReceipt(admission), broken)),
          Effect.flatMap((receipt) =>
            receipt.runId === runId ? Effect.void : refused("runtime_delivery_run_mismatch"),
          ),
          untilDeadline(deadlineAt, () => Effect.fail(new AdmissionTimedOut())),
        );

        // One retry of the unanswered call, after its pause, within the same deadline. A pause
        // that reaches the deadline starts no retry, and the first call's failure stands at
        // once. The choice is made before the pause: a timer can wake before the Clock reaches
        // its time, so a reading taken after waking cannot decide it.
        const retry = (first: ApplicationUnanswered) =>
          Effect.gen(function* () {
            const retryAt = (yield* Clock.currentTimeMillis) + admissionRetryPauseMs;

            if (retryAt >= deadlineAt) return yield* first;
            yield* sleepUntil(retryAt);

            return yield* attempt;
          });

        yield* attempt.pipe(
          Effect.catchTag("ApplicationUnanswered", retry),
          Effect.catchTags({
            // The application is unavailable, with the last failure as the error's cause.
            ApplicationUnanswered: (unanswered) =>
              Effect.fail(
                new AuthorizationFailure({
                  message: "runtime_delivery_unavailable",
                  cause: unanswered.cause,
                }),
              ),
            AdmissionTimedOut: () =>
              Effect.fail(
                new AuthorizationFailure({
                  message: "runtime_delivery_unavailable",
                  cause: new Error("runtime_delivery_admission_timeout"),
                }),
              ),
          }),
        );
      }),
    deliver: <Callback extends ApplicationCallback>(
      target: RuntimeDeliveryTarget | null,
      callback: Callback,
      delivery: ApplicationDelivery<Callback>,
    ): Effect.Effect<ApplicationAnswer<Callback>, ApplicationRefused | ApplicationUnanswered> =>
      Effect.gen(function* () {
        if (target === null) return yield* unaddressed("runtime_delivery_unconfigured");

        const selected = yield* select(target).pipe(
          Effect.mapError((cause) => new ApplicationUnanswered({ cause })),
        );

        // Each delivery names its own Run, which must be the one the target's context names.
        if (delivery.runId !== selected.runId)
          return yield* unaddressed("runtime_delivery_run_mismatch");

        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: `callback` names the method `delivery` was typed for, and that method answers `ApplicationAnswer<Callback>`; TypeScript does not correlate the two through the index.
        const call = selected.callbacks[callback] as (
          delivered: ApplicationDelivery<Callback>,
        ) => Effect.Effect<ApplicationAnswer<Callback>, ApplicationRefused | ApplicationUnanswered>;

        return yield* call(delivery);
      }),
  };
}
