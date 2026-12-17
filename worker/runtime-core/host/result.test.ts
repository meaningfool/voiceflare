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

describe("the end reason a live Run's terminal result names", () => {
  it.each([
    ["participant_stopped", "completed"],
    ["participant_disconnected", "interrupted"],
    ["runtime_failed", "interrupted"],
  ] as const)("a Stop for %s ends the Run %s, naming that reason", (cause, outcome) => {
    expect(stoppedWhileLive(cause)).toMatchObject({ outcome, reason: cause });
  });
});

describe("the end reason a silent Run's terminal result names", () => {
  it("a Run whose Start set a silence limit, in which the participant never spoke, ends interrupted, naming participant_silent", () => {
    const sim = onRealtime(providerLedDesign, withoutFarewell, "not_allowed", 20_000);
    const openai = fakeOpenAi(sim);
    goLive(sim);
    openai.settle();

    for (const step of [20_000, 0, 9_000, 1_000]) {
      sim.advance(step);
      openai.settle();
    }

    const { lifecycle, record } = sim.stored();

    expect(
      terminalResult(
        "run",
        lifecycle,
        record,
        { revision: 0, digest: `sha256:${"0".repeat(64)}`, turnCount: 0 },
        null,
      ),
    ).toMatchObject({ outcome: "interrupted", reason: "participant_silent" });
  });
});
