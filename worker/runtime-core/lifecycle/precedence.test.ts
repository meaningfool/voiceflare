import { expect, test } from "vitest";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import { withFarewell } from "../designs/api/inputSamples.testing.ts";
import {
  feed as feedRealtime,
  goLive as goLiveOnRealtime,
  onRealtime,
  recorded as realtimeDrivers,
} from "../run/realtime.testing.ts";
import {
  commandsSince,
  goLive,
  scenario,
  settleEnding,
  type FakeSimulation,
} from "../run/scenario.testing.ts";

function result(sim: FakeSimulation) {
  return sim.deliveries().map(({ outcome, endReason, warnings }) => ({
    outcome,
    endReason,
    warnings,
  }));
}

/** Moves to the last step and asks for the next question there: the fake closes. */
function closeByTool(sim: FakeSimulation): void {
  sim.raw({
    type: "tool_call",
    callId: "call-1",
    name: "next_question",
    outputId: "out-1",
  });
  sim.raw({
    type: "tool_call",
    callId: "call-2",
    name: "next_question",
    outputId: "out-2",
  });
}

const stop = {
  source: "browser",
  kind: "stop",
  cause: "participant_stopped",
} as const;

test("D12 · the first end holds: Stop after the Run began ending keeps its end reason, and nothing reopens an ended Run", () => {
  const sim = scenario({ onTimeLimit: "speak" });
  goLive(sim);
  sim.advance(60_000);
  sim.send(stop);
  expect(sim.stored().lifecycle.end).toStrictEqual({
    reason: "timebox_reached",
    outcome: "ended",
    cause: "time_limit",
    interrupted: false,
  });
  settleEnding(sim);
  const writes = sim.writes().length;
  const commands = sim.commands().length;
  sim.send(stop);
  sim.raw({ type: "failure", code: "x" });
  sim.raw({ type: "closed" });

  expect(result(sim)).toStrictEqual([
    { outcome: "ended", endReason: "timebox_reached", warnings: [] },
  ]);
  expect(sim.writes().length).toBe(writes);
  expect(commandsSince(sim, commands)).toStrictEqual([]);
});

test("D6 · the time limit runs from when the Run goes live, not from its creation", () => {
  const sim = scenario({ onTimeLimit: "speak" });
  sim.raw({ type: "connected", handle: "session-1" });
  sim.advance(12_000);
  sim.send({ source: "browser", kind: "browser_audio_ready" });
  sim.advance(59_999);
  expect(sim.stored().lifecycle.phase).toBe("live");
  sim.advance(1);

  expect(sim.stored().lifecycle.phase).toBe("ending");
  expect(sim.stored().lifecycle.end?.reason).toBe("timebox_reached");
});

test("D6 · a time limit due during closing changes nothing: the closing keeps its reason and its own cutoff", () => {
  const sim = scenario();
  goLive(sim);
  sim.advance(55_000);
  closeByTool(sim);
  // The time limit would fall due at 60 s; the closing's cutoff is at 65 s.
  sim.advance(9_999);
  expect(sim.stored().lifecycle.phase).toBe("closing");
  sim.advance(1);
  settleEnding(sim);

  expect(result(sim)).toStrictEqual([
    {
      outcome: "ended",
      endReason: "agent_requested_end",
      warnings: ["closing_cutoff_exhausted"],
    },
  ]);
});

test("D4 · browser audio ready after Stop releases no opening: the Run ends as the participant stopped", () => {
  const sim = scenario();
  sim.raw({ type: "connected", handle: "session-1" });
  sim.send(stop);
  const before = sim.commands().length;
  sim.send({ source: "browser", kind: "browser_audio_ready" });

  expect(commandsSince(sim, before)).toStrictEqual([]);
  settleEnding(sim);
  expect(result(sim)).toStrictEqual([
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);
});

test("D12 · a provider failure before the Run is live fails it, and no opening is released", () => {
  const sim = scenario();
  sim.raw({ type: "connected", handle: "session-1" });
  sim.raw({ type: "failure", code: "x" });
  const before = sim.commands().length;
  sim.send({ source: "browser", kind: "browser_audio_ready" });

  expect(commandsSince(sim, before)).toStrictEqual([]);
  settleEnding(sim);
  expect(result(sim)).toStrictEqual([
    { outcome: "failed", endReason: "runtime_failed", warnings: [] },
  ]);
});

test("D19 · D14 · a restart in Ending keeps Ending's original cutoff", () => {
  const sim = scenario();
  goLive(sim);
  sim.advance(1_000);
  sim.send(stop);
  sim.advance(4_000);
  sim.restart(3_000);
  sim.advance(2_999);
  expect(sim.stored().lifecycle.phase).toBe("ending");
  sim.advance(1);

  expect(sim.stored().lifecycle.phase).toBe("ended");
  expect(result(sim)[0]?.warnings.includes("drain_timed_out")).toBe(true);
});

test("D27 · D14 · after a restart a retry already set keeps its time, and delivery still stops 30 s after the result froze", () => {
  const sim = scenario();
  goLive(sim);
  sim.send(stop);
  settleEnding(sim);
  const frozenAt = sim.now();
  sim.send({
    source: "runtime",
    kind: "delivery_outcome",
    attempt: 1,
    outcome: "temporary_failure",
  });
  sim.restart();
  sim.advance(1_999);
  expect(sim.deliveries().length).toBe(1);
  sim.advance(1);
  expect(sim.deliveries().length).toBe(2);

  // The second attempt was in flight when the Runtime went down for longer than the limit.
  sim.restart(29_000);
  expect(sim.deliveries().length).toBe(2);
  expect(sim.stored().lifecycle.delivery).toStrictEqual({
    status: "expired",
    attempts: 2,
    frozenAt,
  });
});

test("D12 · S1 · a session the provider closes while live ends the Run as runtime_failed", () => {
  const realtime = onRealtime(providerLedDesign, withFarewell);
  goLiveOnRealtime(realtime);
  feedRealtime(realtime, realtimeDrivers.sessionClosed());
  const end = realtime.stored().lifecycle.end;

  expect({ reason: end?.reason, outcome: end?.outcome }).toStrictEqual({
    reason: "runtime_failed",
    outcome: "failed",
  });
});
