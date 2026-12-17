import { Effect } from "effect";
import { expect, it } from "vitest";
import { deliveryCallbacks } from "./runtimeApplicationDelivery.ts";
import { ApplicationRefused, type ApplicationReceipt } from "./shared/contracts/application.ts";
import type { RuntimeTerminalResult } from "./shared/contracts/runtimeTerminalResult.ts";

const result: RuntimeTerminalResult = {
  runId: "run-1",
  outcome: "failed_to_start",
  endedAt: 5_000,
  runtimeUsage: { completeness: "complete", observations: [] },
};

/** The receipt the application stored, which contradicts the result it refuses. */
const stored: ApplicationReceipt = {
  version: 2,
  status: "completed",
  storedSnapshot: { revision: 3, digest: "<digest>", turnCount: 2 },
  requestedMatches: false,
};

/** Runtime's callbacks of an application whose every method refuses its delivery with `refusal`. */
const refusedBy = (refusal: ApplicationRefused) => {
  const refuse = () => Effect.fail(refusal);

  return deliveryCallbacks({
    confirmRun: refuse,
    reportReadiness: refuse,
    recordTranscript: refuse,
    completeRun: refuse,
  });
};

/** How Runtime's callbacks revive the application's refusal of a terminal result. */
const revived = (refusal: ApplicationRefused) =>
  refusedBy(refusal)
    .completeRun(result)
    .pipe(
      Effect.flip,
      // The refusal's own fields, as a plain object: those it names, and no other.
      Effect.map((failure) =>
        failure instanceof ApplicationRefused
          ? Object.fromEntries(Object.entries(failure))
          : failure._tag,
      ),
      Effect.runPromise,
    );

it("revives the application's refusal of a delivery with its status, its error code and the receipt it stored", async () => {
  expect(await revived(new ApplicationRefused({ status: 409, receipt: stored }))).toStrictEqual({
    _tag: "ApplicationRefused",
    status: 409,
    receipt: stored,
  });
  expect(
    await revived(new ApplicationRefused({ status: 400, error: "invalid_terminal_result" })),
  ).toStrictEqual({ _tag: "ApplicationRefused", status: 400, error: "invalid_terminal_result" });
});
