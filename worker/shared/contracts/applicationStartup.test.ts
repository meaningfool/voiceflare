import { describe, expect, it } from "vitest";

import {
  decodeApplicationStartupDisposition,
  decodeRuntimeReadinessCallback,
} from "./applicationStartup.ts";

describe("Application startup consumer contracts", () => {
  it("decodes the finite readiness and startup protocol", () => {
    expect(decodeRuntimeReadinessCallback({ runId: "run_1", liveAt: 123 })).toEqual({
      runId: "run_1",
      liveAt: 123,
    });
    expect(
      decodeApplicationStartupDisposition({
        runId: "run_1",
        disposition: "failed",
        decidedAt: 124,
        reason: "deadline_expired",
        stopRequired: true,
      }),
    ).toEqual({
      runId: "run_1",
      disposition: "failed",
      decidedAt: 124,
      reason: "deadline_expired",
      stopRequired: true,
    });
  });

  it.each([
    {},
    { runId: "run_1" },
    { runId: 1, liveAt: 123 },
    { runId: "run_1", liveAt: "123" },
    { runId: "run_1", liveAt: 123, extra: true },
    Object.create({ runId: "run_1", liveAt: 123 }),
  ])("rejects invalid readiness callback %j", (value) => {
    expect(() => decodeRuntimeReadinessCallback(value)).toThrow();
  });

  it.each([
    {},
    {
      runId: "run_1",
      disposition: "unknown",
      decidedAt: null,
      reason: null,
      stopRequired: false,
    },
    {
      runId: "run_1",
      disposition: "pending",
      decidedAt: null,
      reason: null,
      stopRequired: "false",
    },
    {
      runId: "run_1",
      disposition: "pending",
      decidedAt: null,
      reason: null,
      stopRequired: false,
      extra: true,
    },
  ])("rejects invalid startup disposition %j", (value) => {
    expect(() => decodeApplicationStartupDisposition(value)).toThrow();
  });

  it("excludes inherited extras from owned decoded values", () => {
    const disposition: unknown = Object.assign(Object.create({ extra: true }), {
      runId: "run_1",
      disposition: "succeeded",
      decidedAt: 123,
      reason: "readiness_confirmed",
      stopRequired: false,
    });

    expect(decodeApplicationStartupDisposition(disposition)).toEqual({
      runId: "run_1",
      disposition: "succeeded",
      decidedAt: 123,
      reason: "readiness_confirmed",
      stopRequired: false,
    });
  });
});
