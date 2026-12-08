import { describe, expect, it } from "vitest";
import { withoutFarewell } from "../designs/api/inputSamples.testing.ts";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import { fakeOpenAi, goLive, onRealtime } from "../run/realtime.testing.ts";
import { terminalResult } from "./result.ts";

/**
 * A live Run on Realtime that a Stop ends for `cause`, through Ending's drain checkpoint and
 * cutoff, as its terminal result delivers it.
 */
function stoppedWhileLive(
  cause: "participant_stopped" | "participant_disconnected" | "runtime_failed",
) {
  const sim = onRealtime(providerLedDesign, withoutFarewell);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  sim.send({ source: "browser", kind: "stop", cause });

  for (const step of [0, 9_000, 1_000]) {
    sim.advance(step);
    openai.settle();
  }

  const { lifecycle, record } = sim.stored();

  return terminalResult(
    "run",
    lifecycle,
    record,
    { revision: 0, digest: `sha256:${"0".repeat(64)}`, turnCount: 0 },
    null,
  );
}

describe("D12 · the end reason a live Run's terminal result names", () => {
  it.each([
    ["participant_stopped", "completed"],
    ["participant_disconnected", "interrupted"],
    ["runtime_failed", "interrupted"],
  ] as const)("a Stop for %s ends the Run %s, naming that reason", (cause, outcome) => {
    expect(stoppedWhileLive(cause)).toMatchObject({ outcome, reason: cause });
  });
});
