import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  runtimeUsageObservationSchema,
  type RuntimeUsageObservation,
} from "../shared/contracts/runtimeTerminalResult.ts";
import {
  admitRuntimeUsageOperation,
  applyRuntimeUsageEvidence,
  createRuntimeUsageAccounting,
  markRuntimeUsageIncomplete,
  sealRuntimeUsage,
  settleRuntimeUsageOperation,
  type ConversationUsageEvidence,
} from "./runtimeUsage.ts";

/** Runtime accounts the entries an execution reports; each names its own model. */
describe("Runtime usage accounting", () => {
  it("settles a valid operation with no entries as complete", () => {
    const expected = admitRuntimeUsageOperation(createRuntimeUsageAccounting(), {
      componentRole: "language_model",
      key: "zero",
    });

    const settled = settleRuntimeUsageOperation(expected, {
      componentRole: "language_model",
      key: "zero",
      usage: { status: "valid", observations: [] },
    });

    expect(sealRuntimeUsage(settled)).toEqual({ completeness: "complete", observations: [] });
    expect(settled.processedKeys).toEqual(["zero"]);
  });

  it("sums a replayed operation once", () => {
    const admission = [expected("speech_to_text", "input_1")];

    const terminal = [
      satisfied("speech_to_text", "input_1:0", [entry("speech_to_text", "input_audio", 38)], {
        pendingKey: "speech_to_text:input_1",
      }),
    ];

    let state = applyRuntimeUsageEvidence(createRuntimeUsageAccounting(), admission);
    state = applyRuntimeUsageEvidence(state, terminal);
    state = applyRuntimeUsageEvidence(state, admission);
    state = applyRuntimeUsageEvidence(state, terminal);
    expect(sealRuntimeUsage(state)).toEqual({
      completeness: "complete",
      observations: [entry("speech_to_text", "input_audio", 38)],
    });
    expect(state.pending).toEqual([]);
  });

  it("persists pending identities, sums valid operations once, and preserves sums on failure", () => {
    const usage = [
      entry("language_model", "input_text", 7),
      entry("language_model", "output_text", 2),
    ];

    const state = applyRuntimeUsageEvidence(createRuntimeUsageAccounting(), [
      expected("language_model", "output_1"),
      satisfied("language_model", "output_1", usage),
      satisfied("language_model", "output_1", usage),
      { status: "unavailable", componentRole: "language_model", key: "language_model:output_2" },
    ]);

    expect(sealRuntimeUsage(state)).toEqual({ completeness: "incomplete", observations: usage });
  });

  it("keeps the model each entry names, summing only entries of the same model", () => {
    const named = (model: string, quantity: number): RuntimeUsageObservation => ({
      ...entry("speech_to_text", "input_audio", quantity),
      model,
    });

    const state = applyRuntimeUsageEvidence(createRuntimeUsageAccounting(), [
      satisfied("speech_to_text", "first", [named("first-model", 2), named("second-model", 3)]),
      satisfied("speech_to_text", "second", [named("first-model", 4)]),
    ]);

    expect(sealRuntimeUsage(state).observations).toEqual([
      named("first-model", 6),
      named("second-model", 3),
    ]);
  });

  it("distinguishes complete-empty, incomplete-empty, and unsettled-empty", () => {
    const empty = createRuntimeUsageAccounting();
    expect(sealRuntimeUsage(empty)).toEqual({ completeness: "complete", observations: [] });
    expect(sealRuntimeUsage(markRuntimeUsageIncomplete(empty))).toEqual({
      completeness: "incomplete",
      observations: [],
    });
    expect(
      sealRuntimeUsage(applyRuntimeUsageEvidence(empty, [expected("language_model", "pending")])),
    ).toEqual({ completeness: "incomplete", observations: [] });
  });

  it("aggregates every component across operations, in one order", () => {
    const state = applyRuntimeUsageEvidence(createRuntimeUsageAccounting(), [
      expected("text_to_speech", "output_1"),
      expected("language_model", "output_1"),
      satisfied("text_to_speech", "output_1", [
        entry("text_to_speech", "input_text", 56, "character"),
        entry("text_to_speech", "output_audio", 800, "audio_millisecond"),
      ]),
      satisfied("language_model", "output_1", [entry("language_model", "input_text", 40)]),
      expected("speech_to_text", "opportunity_1"),
      satisfied("speech_to_text", "opportunity_1", [
        entry("speech_to_text", "input_audio", 1_200, "audio_millisecond"),
      ]),
      satisfied("text_to_speech", "output_2", [
        entry("text_to_speech", "input_text", 36, "character"),
      ]),
    ]);

    expect(sealRuntimeUsage(state)).toEqual({
      completeness: "complete",
      observations: [
        entry("language_model", "input_text", 40),
        entry("speech_to_text", "input_audio", 1_200, "audio_millisecond"),
        entry("text_to_speech", "input_text", 92, "character"),
        entry("text_to_speech", "output_audio", 800, "audio_millisecond"),
      ],
    });
  });

  it("preserves prior sums and marks the aggregate incomplete on safe-integer overflow", () => {
    const state = applyRuntimeUsageEvidence(createRuntimeUsageAccounting(), [
      satisfied("speech_to_text", "first", [
        entry("speech_to_text", "input_audio", Number.MAX_SAFE_INTEGER),
      ]),
      satisfied("speech_to_text", "second", [entry("speech_to_text", "input_audio", 1)]),
    ]);

    expect(sealRuntimeUsage(state)).toEqual({
      completeness: "incomplete",
      observations: [entry("speech_to_text", "input_audio", Number.MAX_SAFE_INTEGER)],
    });
  });
});

function expected(component: string, key: string): ConversationUsageEvidence {
  return { status: "expected", componentRole: component, key: `${component}:${key}` };
}

function satisfied(
  component: string,
  key: string,
  measurements: readonly RuntimeUsageObservation[],
  options: Readonly<{ pendingKey?: string }> = {},
): ConversationUsageEvidence {
  return {
    status: "satisfied",
    componentRole: component,
    key: `${component}:${key}`,
    ...options,
    measurements,
  };
}

function entry(
  componentRole: string,
  measure: string,
  quantity: number,
  unit: RuntimeUsageObservation["unit"] = "token",
): RuntimeUsageObservation {
  return Schema.decodeUnknownSync(runtimeUsageObservationSchema)({
    componentRole,
    provider: componentRole === "language_model" ? "openai" : "soniox",
    model: `${componentRole}-model`,
    measure,
    unit,
    quantity,
  });
}
