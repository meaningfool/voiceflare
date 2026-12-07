import assert from "node:assert/strict";
import { test } from "vitest";
import type { RuntimeUsageObservation } from "../../shared/contracts/runtimeTerminalResult.ts";
import { addUsage, emptyUsage, sealUsage, type UsageEvidence } from "./usage.ts";

function entry(
  measure: string,
  quantity: number,
  model = "<speech model>",
  componentRole = "speech_to_speech",
): RuntimeUsageObservation {
  return { componentRole, provider: "openai", model, measure, unit: "token", quantity };
}

const expected = (key: string): UsageEvidence => ({
  status: "expected",
  componentRole: "speech_to_speech",
  key,
});

const satisfied = (
  key: string,
  measurements: readonly RuntimeUsageObservation[],
  pendingKey: string | null = null,
): UsageEvidence => ({
  status: "satisfied",
  componentRole: "speech_to_speech",
  key,
  pendingKey,
  measurements,
});

test("D29 · an operation settled again, or under another key naming the one it settles, is summed once and settles that operation", () => {
  const admission = [expected("reply-1")];
  const settlement = [satisfied("resp-1", [entry("output_text", 5)], "reply-1")];
  const replayed = [admission, settlement, admission, settlement].reduce(addUsage, emptyUsage);

  assert.deepEqual(sealUsage(replayed), {
    completeness: "complete",
    observations: [entry("output_text", 5)],
  });
});

test("D29 · the usage is incomplete while an expected operation never settled, once one settled with unknown usage, and once usage may have gone unreported", () => {
  const settledUnknown: UsageEvidence = {
    status: "unavailable",
    componentRole: "speech_to_speech",
    key: "reply-2",
    pendingKey: null,
  };

  assert.deepEqual(
    [
      [],
      [expected("reply-1")],
      [satisfied("reply-1", [entry("output_text", 5)]), settledUnknown],
      [{ status: "uncertain" } as const],
    ].map((evidence) => sealUsage(addUsage(emptyUsage, evidence))),
    [
      { completeness: "complete", observations: [] },
      { completeness: "incomplete", observations: [] },
      { completeness: "incomplete", observations: [entry("output_text", 5)] },
      { completeness: "incomplete", observations: [] },
    ],
  );
});

test("D29 · entries are summed by component, provider, model, measure and unit, in one order", () => {
  const account = addUsage(emptyUsage, [
    satisfied("reply-1", [entry("output_text", 2, "<first model>"), entry("input_text", 3)]),
    satisfied("reply-2", [entry("output_text", 4, "<first model>")]),
    satisfied("item-1", [entry("input_audio", 7, "<transcription>", "speech_to_text")]),
  ]);

  assert.deepEqual(sealUsage(account).observations, [
    entry("output_text", 6, "<first model>"),
    entry("input_text", 3),
    entry("input_audio", 7, "<transcription>", "speech_to_text"),
  ]);
});

test("D29 · a sum that would no longer be a safe integer keeps the sums before it and makes the usage incomplete", () => {
  const account = addUsage(emptyUsage, [
    satisfied("reply-1", [entry("output_text", Number.MAX_SAFE_INTEGER)]),
    satisfied("reply-2", [entry("output_text", 1)]),
  ]);

  assert.deepEqual(sealUsage(account), {
    completeness: "incomplete",
    observations: [entry("output_text", Number.MAX_SAFE_INTEGER)],
  });
});
