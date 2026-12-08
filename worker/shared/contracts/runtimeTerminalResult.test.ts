import { describe, expect, it } from "vitest";
import { parseRuntimeTerminalResult } from "./runtimeTerminalResult.ts";

describe("failed-start result ingress", () => {
  const result = {
    runId: "response_1",
    outcome: "failed_to_start",
    endedAt: 123,
    runtimeUsage: { completeness: "complete", observations: [] },
  };

  it("returns the owned failed-start value, without sharing the raw object", () => {
    expect(parseRuntimeTerminalResult(result)).toEqual(result);
    expect(parseRuntimeTerminalResult(result)).not.toBe(result);
  });
  it.each([
    {},
    { runId: "response_1", outcome: "failed_to_start", endedAt: 123 },
    { ...result, runtimeUsage: {} },
    { ...result, runtimeUsage: { completeness: "complete", observations: [{}] } },
    { ...result, runtimeUsage: { completeness: 42, observations: [] } },
    { ...result, runtimeUsage: { completeness: "complete", observations: "none" } },
    { ...result, runId: 3 },
    { ...result, runId: " " },
    { ...result, endedAt: -1 },
    { ...result, endedAt: "123" },
    { ...result, endedAt: { at: 123 } },
    { ...result, outcome: "ended" },
    { ...result, liveAt: 1 },
    { ...result, transcript: { turns: [] } },
    { ...result, endedAt: Number.MAX_SAFE_INTEGER + 1 },
  ])("rejects malformed or expanded result %j", (value) => {
    expect(parseRuntimeTerminalResult(value)).toBeNull();
  });
  it("cannot obtain required fields from the prototype", () => {
    expect(parseRuntimeTerminalResult(Object.create(result))).toBeNull();
    const own: unknown = Object.assign(Object.create({ leaked: true }), result);
    expect(parseRuntimeTerminalResult(own)).toEqual(result);
  });
});

describe("lost result ingress", () => {
  const lost = {
    runId: "response_1",
    outcome: "lost",
    endedAt: 123,
    runtimeUsage: { completeness: "incomplete", observations: [] },
    runtimeVersion: "0f6a2c1e-version",
  };

  it("keeps a lost result, with the fields a failed start carries", () => {
    expect(parseRuntimeTerminalResult(lost)).toEqual(lost);

    const { runtimeVersion: _version, ...unversioned } = lost;
    expect(parseRuntimeTerminalResult(unversioned)).toEqual(unversioned);
  });
  it.each([
    { liveAt: 100 },
    { transcriptSnapshot: { revision: 0, digest: `sha256:${"0".repeat(64)}`, turnCount: 0 } },
    { transcriptCompleteness: "incomplete" },
    { transcriptIncompleteReasons: [] },
    { reason: "runtime_failed" },
  ])("rejects a lost result that carries a live field or a reason: %j", (extra) => {
    expect(parseRuntimeTerminalResult({ ...lost, ...extra })).toBeNull();
  });
  it.each([{ runtimeUsage: undefined }, { endedAt: -1 }, { runId: " " }, { outcome: "Lost" }])(
    "rejects a malformed lost result: %j",
    (malformed) => {
      expect(parseRuntimeTerminalResult({ ...lost, ...malformed })).toBeNull();
    },
  );
});

describe("the Runtime's version on a result (#1273)", () => {
  const failed = {
    runId: "response_1",
    outcome: "failed_to_start",
    endedAt: 123,
    runtimeUsage: { completeness: "complete", observations: [] },
  };

  const live = {
    runId: "response_1",
    outcome: "completed",
    reason: "participant_stopped",
    liveAt: 100,
    endedAt: 200,
    transcriptSnapshot: { revision: 0, digest: `sha256:${"0".repeat(64)}`, turnCount: 0 },
    transcriptCompleteness: "complete",
    transcriptIncompleteReasons: [],
    runtimeUsage: { completeness: "complete", observations: [] },
  };

  it("keeps the version a Runtime names, or none, and reads results that carry no version", () => {
    for (const result of [failed, live])
      for (const runtimeVersion of ["0f6a2c1e-version", null, undefined]) {
        const value = runtimeVersion === undefined ? result : { ...result, runtimeVersion };
        expect(parseRuntimeTerminalResult(value)).toEqual(value);
      }
  });
  it.each([42, { id: "0f6a2c1e-version" }])("rejects a version that is not text: %j", (version) => {
    expect(parseRuntimeTerminalResult({ ...failed, runtimeVersion: version })).toBeNull();
    expect(parseRuntimeTerminalResult({ ...live, runtimeVersion: version })).toBeNull();
  });
});

describe("the reason an interrupted result names", () => {
  const interrupted = {
    runId: "response_1",
    outcome: "interrupted",
    liveAt: 100,
    endedAt: 200,
    transcriptSnapshot: { revision: 0, digest: `sha256:${"0".repeat(64)}`, turnCount: 0 },
    transcriptCompleteness: "complete",
    transcriptIncompleteReasons: [],
    runtimeUsage: { completeness: "complete", observations: [] },
  };

  it("keeps the end reason it names, and reads a result from a Runtime that names none", () => {
    for (const reason of ["participant_disconnected", "runtime_failed", "agent_requested_end"])
      expect(parseRuntimeTerminalResult({ ...interrupted, reason })).toEqual({
        ...interrupted,
        reason,
      });
    expect(parseRuntimeTerminalResult(interrupted)).toEqual(interrupted);
  });
  it.each(["unknown", "", 42, null])("rejects a reason that is no end reason: %j", (reason) => {
    expect(parseRuntimeTerminalResult({ ...interrupted, reason })).toBeNull();
  });
  it("rejects a reason on a failed start", () => {
    expect(
      parseRuntimeTerminalResult({
        runId: "response_1",
        outcome: "failed_to_start",
        endedAt: 123,
        runtimeUsage: { completeness: "complete", observations: [] },
        reason: "runtime_failed",
      }),
    ).toBeNull();
  });
});

describe("Conversation evidence gap result ingress", () => {
  const result = {
    runId: "gap_run",
    outcome: "interrupted",
    liveAt: 100,
    endedAt: 200,
    transcriptSnapshot: { revision: 0, digest: `sha256:${"0".repeat(64)}`, turnCount: 0 },
    transcriptCompleteness: "incomplete",
    transcriptIncompleteReasons: [{ kind: "conversation_evidence_gap" }],
    runtimeUsage: { completeness: "complete", observations: [] },
  };

  it("owns the finite gap reason while retaining older complete results", () => {
    expect(parseRuntimeTerminalResult(result)).toEqual(result);
    expect(
      parseRuntimeTerminalResult({
        ...result,
        transcriptCompleteness: "complete",
        transcriptIncompleteReasons: [],
      }),
    ).not.toBeNull();
  });
  it.each([
    { kind: "conversation_evidence_gap", itemId: "unowned" },
    { kind: 42 },
    { kind: "unbounded_evidence_gap" },
    {},
  ])("rejects malformed gap reason %j", (reason) => {
    expect(
      parseRuntimeTerminalResult({ ...result, transcriptIncompleteReasons: [reason] }),
    ).toBeNull();
  });
  it("rejects a complete result carrying a gap and inherited reasons", () => {
    expect(
      parseRuntimeTerminalResult({ ...result, transcriptCompleteness: "complete" }),
    ).toBeNull();
    expect(
      parseRuntimeTerminalResult({
        ...result,
        transcriptIncompleteReasons: [Object.create({ kind: "conversation_evidence_gap" })],
      }),
    ).toBeNull();
  });
});

describe("published usage entries", () => {
  const result = {
    runId: "usage_run",
    outcome: "failed_to_start",
    endedAt: 123,
    runtimeUsage: { completeness: "complete", observations: [] },
  };

  const entry = {
    componentRole: "text_to_speech",
    provider: "soniox",
    model: "tts-rt-v2",
    measure: "input_text",
    unit: "character",
    quantity: 92,
  };

  const withEntries = (observations: readonly unknown[]) => ({
    ...result,
    runtimeUsage: { completeness: "complete", observations },
  });

  it("accepts any declared names in each unit of the closed list", () => {
    const observations = [
      { ...entry, componentRole: "language_model", provider: "openai", unit: "token" },
      {
        ...entry,
        componentRole: "speech_to_text",
        measure: "input_audio",
        unit: "audio_millisecond",
      },
      entry,
    ];

    expect(parseRuntimeTerminalResult(withEntries(observations))).toEqual(
      withEntries(observations),
    );
  });
  it.each([
    { ...entry, unit: "second" },
    { ...entry, componentRole: " " },
    { ...entry, provider: "" },
    { ...entry, model: 42 },
    { ...entry, measure: undefined },
    { ...entry, quantity: 0 },
    { ...entry, quantity: 1.5 },
    { ...entry, extra: true },
  ])("rejects an entry outside the fixed shape %j", (invalid) => {
    expect(parseRuntimeTerminalResult(withEntries([invalid]))).toBeNull();
  });
  it("rejects repeated or unordered entries", () => {
    expect(parseRuntimeTerminalResult(withEntries([entry, entry]))).toBeNull();
    expect(
      parseRuntimeTerminalResult(
        withEntries([entry, { ...entry, componentRole: "language_model" }]),
      ),
    ).toBeNull();
  });
});
