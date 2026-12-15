import { describe, expect, it } from "vitest";
import {
  scenarioOfTags,
  scenarios,
  scenariosOf,
  scenarioTags,
  selectExecutions,
} from "./scenarios.ts";

// A paid run spends its calls on the executions `VOICE_EXECUTION` selects, and its report and
// evidence name each test's execution: a wrong selection would spend them on another, or on none.

describe("the execution selector", () => {
  it.each([
    ["unset", undefined],
    ["empty, as the Voice workflow passes no input", ""],
    ["realtime", "realtime"],
  ])("selects OpenAI Realtime alone when %s", (_case, selector) => {
    expect(selectExecutions(selector)).toEqual(["realtime"]);
  });

  it("selects Gemini Live or Cascade alone, or every execution in the suite's order", () => {
    expect(selectExecutions("gemini-live")).toEqual(["gemini-live"]);
    expect(selectExecutions("cascade")).toEqual(["cascade"]);
    expect(selectExecutions("all")).toEqual(["realtime", "gemini-live", "cascade"]);
  });

  it.each(["Gemini", "Realtime", "toString"])(
    "refuses %s, naming the executions there are",
    (selector) => {
      expect(() => selectExecutions(selector)).toThrow(
        `VOICE_EXECUTION names no execution: "${selector}". Name one of realtime, gemini-live, cascade, all.`,
      );
    },
  );
});

describe("the scenarios", () => {
  const shared = [
    "finish-with-farewell",
    "stop-mid-speech",
    "stop-while-agent-speaks",
    "time-limit-with-farewell",
    "interruption-allowed",
    "leaked-speech-ignored",
  ];

  it("are the six every execution shares, and the hesitation check on Gemini Live and Cascade alone", () => {
    expect(scenariosOf("realtime").map((scenario) => scenario.id)).toEqual(shared);

    for (const execution of ["gemini-live", "cascade"] as const)
      expect(scenariosOf(execution).map((scenario) => scenario.id)).toEqual([
        ...shared,
        "hesitation-not-allowed",
      ]);
  });

  it.each(scenarios)("tag $id's test with its execution, Runtime and id", (scenario) => {
    const tags = scenarioTags("realtime", scenario);

    expect(tags).toEqual(["@realtime", `@${scenario.runtime}`, `@${scenario.id}`]);
    expect(scenarioOfTags(tags)).toEqual({ execution: "realtime", scenario });
  });

  it("read no scenario from a test tagged with no execution", () => {
    expect(scenarioOfTags(["@gate", "@stop-mid-speech"])).toBeUndefined();
  });
});
