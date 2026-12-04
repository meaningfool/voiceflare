import { describe, expect, it } from "vitest";
import {
  decodeRuntimeTranscriptUpdatedCallback,
  isRuntimeEndReason,
  isRuntimeTerminalOutcome,
  isRuntimeTranscriptPayload,
  isRuntimeTranscriptSnapshotRef,
  isRuntimeTranscriptTurn,
  runtimeTranscriptUpdatedCallbackType,
  type RuntimeTranscriptPayload,
  type RuntimeTranscriptTurn,
} from "./runtimeControllerCallback.ts";

function checkStrictTranscriptNarrowing(value: RuntimeTranscriptPayload): void {
  if (isRuntimeTranscriptPayload(value, { requireTranscriptTurns: true })) {
    const firstTurn: RuntimeTranscriptTurn | undefined = value.turns[0];
    void firstTurn;
  }
}

void checkStrictTranscriptNarrowing;

describe("Runtime Controller protocol contracts", () => {
  it("validates the shared terminal outcome and end-reason vocabulary", () => {
    for (const outcome of ["ended", "failed"]) expect(isRuntimeTerminalOutcome(outcome)).toBe(true);
    expect(isRuntimeTerminalOutcome("completed")).toBe(false);

    for (const reason of [
      "participant_stopped",
      "timebox_reached",
      "agent_requested_end",
      "participant_disconnected",
      "runtime_failed",
    ])
      expect(isRuntimeEndReason(reason)).toBe(true);
    expect(isRuntimeEndReason("agent_completed_interview")).toBe(false);
    expect(isRuntimeEndReason("future_reason")).toBe(false);
  });

  it("keeps nested current-contract validators as typed predicates", () => {
    expect(Object.hasOwn(isRuntimeTerminalOutcome, "boundary")).toBe(false);
    expect(Object.hasOwn(isRuntimeEndReason, "boundary")).toBe(false);
    expect(Object.hasOwn(isRuntimeTranscriptTurn, "boundary")).toBe(false);
    expect(Object.hasOwn(isRuntimeTranscriptPayload, "boundary")).toBe(false);
    expect(Object.hasOwn(isRuntimeTranscriptSnapshotRef, "boundary")).toBe(false);
  });

  it("accepts only the current snapshot-identified transcript callback", () => {
    const callback = {
      version: 2,
      type: runtimeTranscriptUpdatedCallbackType,
      runId: "run_123",
      snapshot: {
        revision: 1,
        digest: `sha256:${"0".repeat(64)}`,
        turnCount: 1,
        transcript: {
          turns: [{ role: "participant", text: "The hallway track was useful." }],
        },
      },
    };

    const decoded = decodeRuntimeTranscriptUpdatedCallback({
      ...callback,
      ignored: { fromRawInput: true },
      snapshot: {
        ...callback.snapshot,
        ignored: { fromRawInput: true },
        transcript: {
          ...callback.snapshot.transcript,
          ignored: { fromRawInput: true },
          turns: [
            {
              ...callback.snapshot.transcript.turns[0],
              ignored: { fromRawInput: true },
            },
          ],
        },
      },
    });

    expect(decoded).toEqual(callback);
    expect(decoded).not.toBe(callback);
    expect(decoded.snapshot).not.toBe(callback.snapshot);
    expect(decoded.snapshot.transcript).not.toBe(callback.snapshot.transcript);
    expect(decoded.snapshot.transcript.turns).not.toBe(callback.snapshot.transcript.turns);
    expect(decoded.snapshot.transcript.turns[0]).not.toBe(callback.snapshot.transcript.turns[0]);
    expect(decoded).not.toHaveProperty("ignored");
    expect(decoded.snapshot).not.toHaveProperty("ignored");
    expect(decoded.snapshot.transcript).not.toHaveProperty("ignored");
    expect(decoded.snapshot.transcript.turns[0]).not.toHaveProperty("ignored");
    expect(() => decodeRuntimeTranscriptUpdatedCallback({ ...callback, version: 1 })).toThrow();
    expect(() =>
      decodeRuntimeTranscriptUpdatedCallback({ ...callback, version: undefined }),
    ).toThrow();
    expect(() =>
      decodeRuntimeTranscriptUpdatedCallback({
        ...callback,
        snapshot: { ...callback.snapshot, turnCount: 2 },
      }),
    ).toThrow();

    for (const role of ["participant", "conversationAgent"]) {
      expect(
        decodeRuntimeTranscriptUpdatedCallback({
          ...callback,
          snapshot: {
            ...callback.snapshot,
            transcript: { turns: [{ role, text: "Current turn" }] },
          },
        }).snapshot.transcript.turns,
      ).toEqual([{ role, text: "Current turn" }]);
    }

    for (const inherited of [{ role: "participant" }, { text: "Inherited turn" }]) {
      const turn = { role: "participant", text: "Current turn" };

      for (const key of Object.keys(inherited)) Reflect.deleteProperty(turn, key);
      Object.setPrototypeOf(turn, inherited);
      expect(() =>
        decodeRuntimeTranscriptUpdatedCallback({
          ...callback,
          snapshot: { ...callback.snapshot, transcript: { turns: [turn] } },
        }),
      ).toThrow();
    }

    for (const role of ["moderator", 42]) {
      expect(() =>
        decodeRuntimeTranscriptUpdatedCallback({
          ...callback,
          snapshot: {
            ...callback.snapshot,
            transcript: { turns: [{ role, text: "Invalid role" }] },
          },
        }),
      ).toThrow();
    }

    expect(isRuntimeTranscriptPayload({ turns: [] }, { requireTranscriptTurns: true })).toBe(true);
    expect(isRuntimeTranscriptPayload({ turns: [{}] })).toBe(true);
    expect(isRuntimeTranscriptPayload({ turns: [{}] }, { requireTranscriptTurns: true })).toBe(
      false,
    );
    expect(isRuntimeTranscriptPayload({})).toBe(false);
    expect(() => decodeRuntimeTranscriptUpdatedCallback(null)).toThrow();
    expect(() => decodeRuntimeTranscriptUpdatedCallback([])).toThrow();
  });
});
