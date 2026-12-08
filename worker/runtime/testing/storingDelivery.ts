// An application that admits every Run and stores every delivery, for tests of Runtime's host:
// each method answers with the receipt Lab answers a delivery it stored with.
import { Effect } from "effect";
import type {
  ApplicationAnswer,
  ApplicationCallback,
  ApplicationDelivery,
} from "../applicationCallbacks.ts";
import type { RuntimeDelivery } from "../runtimeDelivery.ts";
import type { RuntimeTranscriptSnapshotRef } from "../../shared/runtimeTranscriptSnapshot.ts";

const stored = <Status extends "stored" | "completed">(
  status: Status,
  { revision, digest, turnCount }: RuntimeTranscriptSnapshotRef,
) => ({
  version: 2 as const,
  status,
  requestedMatches: true,
  storedSnapshot: { revision, digest, turnCount },
});

/** What an application that stores every delivery answers it with. */
const storedAnswers = {
  reportReadiness: ({ runId, liveAt }) => ({
    runId,
    disposition: "succeeded",
    decidedAt: liveAt,
    reason: null,
    stopRequired: false,
  }),
  recordTranscript: ({ snapshot }) => stored("stored", snapshot),
  completeRun: (result) =>
    result.outcome === "failed_to_start" || result.outcome === "lost"
      ? { ok: true }
      : stored("completed", result.transcriptSnapshot),
} satisfies {
  readonly [Callback in ApplicationCallback]: (
    delivery: ApplicationDelivery<Callback>,
  ) => ApplicationAnswer<Callback>;
};

/** The answer to one delivery of an application that stores every delivery. */
export function storedAnswer<Callback extends ApplicationCallback>(
  callback: Callback,
  delivery: ApplicationDelivery<Callback>,
): ApplicationAnswer<Callback> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: `storedAnswers[callback]` answers the delivery `callback` names; TypeScript does not correlate the two through the index.
  const answer = storedAnswers[callback] as (
    delivered: ApplicationDelivery<Callback>,
  ) => ApplicationAnswer<Callback>;

  return answer(delivery);
}

/**
 * Runtime's delivery to an application that admits every Run and stores every delivery, after
 * `observe` sees it.
 */
export function storingDelivery(
  observe: (callback: ApplicationCallback, delivery: unknown) => void = () => undefined,
): RuntimeDelivery {
  return {
    authorize: () => Effect.void,
    deliver: (_target, callback, delivery) =>
      Effect.sync(() => {
        observe(callback, delivery);

        return storedAnswer(callback, delivery);
      }),
  };
}
