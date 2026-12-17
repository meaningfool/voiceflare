// Runtime's side of its bounded calls on workerd (applicationCallbacks.platform.test.ts): each
// request names one bounded call to make to the stalling application
// (./stalledApplication.worker.testing.ts) through the callbacks Runtime makes from the
// application's typed RPC stub: `admission`, `publication`, or `passed`, a publication whose
// deadline has already passed.
import { Effect } from "effect";
import { deliverSnapshot } from "../runtime-core/host/delivery.ts";
import { deliveryCallbacks } from "../runtimeApplicationDelivery.ts";
import { createRuntimeHostDelivery } from "../runtimeHostDelivery.ts";
import type { ApplicationMethods } from "../shared/contracts/application.ts";
import type { RpcBinding } from "../shared/contracts/rpcBinding.ts";
import { applicationDeliveryTarget } from "../shared/contracts/runtimeDelivery.ts";
import { createRuntimeTranscriptSnapshot } from "../shared/runtimeTranscriptSnapshot.ts";
import { applicationStub } from "./testing/applicationCallbacks.ts";

/** The stalling application, as its service binding carries it. */
type StalledApplication = RpcBinding<ApplicationMethods> &
  Readonly<{ calls(): Promise<number>; release(): Promise<number> }>;

type CallerEnvironment = Readonly<{ APPLICATION: StalledApplication }>;

const target = applicationDeliveryTarget("run_stalled");

/**
 * The deadline given to the admission and to the delivery attempt: long enough for Runtime to
 * reach the application on a busy machine, where its first call can run more than 20 ms before it
 * checks the deadline. The application stalls until the caller released it, so the caller stops
 * at its bound after the application's call began (#1371).
 */
const deadlineMs = 250;

/** One bounded call: what the caller answered. */
async function boundedCall(call: string, env: CallerEnvironment): Promise<unknown> {
  const delivery = createRuntimeHostDelivery({
    APPLICATION_CALLBACKS: deliveryCallbacks(applicationStub(env.APPLICATION)),
  });

  if (call === "admission")
    return Effect.runPromise(
      delivery.authorize(target, "run_stalled", Date.now() + deadlineMs).pipe(
        Effect.as("admitted"),
        Effect.catch((caught) => Effect.succeed(caught.message)),
      ),
    );

  const snapshot = await createRuntimeTranscriptSnapshot(1, { turns: [] });
  const deadlineAt = call === "passed" ? Date.now() - 1 : Date.now() + deadlineMs;

  return Effect.runPromise(deliverSnapshot(delivery, "run_stalled", target, snapshot, deadlineAt));
}

export default {
  async fetch(request, env) {
    const call = new URL(request.url).pathname.slice(1);
    const before = await env.APPLICATION.calls();
    const started = Date.now();
    const answer = await boundedCall(call, env);
    const elapsed = Date.now() - started;
    // The caller has stopped waiting: the application's stalled calls answer now, and the count
    // includes every call the caller made.
    const calls = (await env.APPLICATION.release()) - before;

    return Response.json({ answer, elapsed, calls });
  },
} satisfies ExportedHandler<CallerEnvironment>;
