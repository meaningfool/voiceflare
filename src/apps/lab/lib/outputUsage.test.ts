import { describe, expect, it } from "vitest";
import type { LabRunDetail } from "../data/labRunStore";
import { formatOutputUsage, getOutputUsageSummary, getTurnOutputTokens } from "./outputUsage";

const baseRun: LabRunDetail = {
  runId: "run_1",
  startedAt: 1,
  transcriptTurnCount: 5,
  transcript: {
    turns: [
      { role: "conversationAgent", text: "First answer", outputTokens: 79 },
      { role: "participant", text: "Question" },
      { role: "conversationAgent", text: "Second answer", outputTokens: 80 },
      { role: "conversationAgent", text: "Unknown usage", outputTokens: null },
      { role: "conversationAgent", text: "Long answer", outputTokens: 101 },
    ],
  },
  maxOutputTokens: 100,
};

describe("Lab response output usage", () => {
  it("summarizes the replies whose turns report output tokens", () => {
    expect(getOutputUsageSummary(baseRun)).toEqual({
      peak: 101,
      nearLimitCount: 2,
      responseCount: 3,
    });
    expect(formatOutputUsage(80, 100)).toBe("80 / 100 output tokens (80%)");
  });

  it("gives each interviewer turn its own output tokens, and none to a turn whose tokens are unknown", () => {
    expect([...getTurnOutputTokens(baseRun).entries()]).toEqual([
      [1, 79],
      [3, 80],
      [5, 101],
    ]);
  });

  it("reports no usage for a run saved before turns carried their output tokens", () => {
    const run: LabRunDetail = {
      ...baseRun,
      transcript: { turns: [{ role: "conversationAgent", text: "First answer" }] },
    };

    expect(getOutputUsageSummary(run)).toEqual({
      peak: null,
      nearLimitCount: 0,
      responseCount: 0,
    });
  });

  it("shows unlimited counts without percentages", () => {
    const run = { ...baseRun, maxOutputTokens: "inf" as const };
    expect(getOutputUsageSummary(run)).toEqual({
      peak: 101,
      nearLimitCount: null,
      responseCount: 3,
    });
    expect(formatOutputUsage(101, "inf")).toBe("101 output tokens");
  });
});
