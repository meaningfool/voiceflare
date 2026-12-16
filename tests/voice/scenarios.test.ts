import { describe, expect, it } from "vitest";
import {
  cascadeKeys,
  executionKeys,
  scenarioOfTags,
  scenarios,
  scenarioTags,
  selectCascadeProviders,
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

describe("Cascade's providers", () => {
  // The default run stays on Soniox, Cerebras and Soniox, so that paid runs do not multiply across
  // combinations; a manual spot-check names another provider for a part.
  it("are Soniox, Cerebras and Soniox unless a part's variable names another, unset or empty", () => {
    const defaults = { speechInput: "soniox", languageModel: "cerebras", speechOutput: "soniox" };

    expect(selectCascadeProviders({})).toEqual(defaults);
    expect(selectCascadeProviders({ CASCADE_STT: "", CASCADE_LLM: "", CASCADE_TTS: "" })).toEqual(
      defaults,
    );
    expect(
      selectCascadeProviders({
        CASCADE_STT: "gradium",
        CASCADE_LLM: "openai",
        CASCADE_TTS: "gradium",
      }),
    ).toEqual({ speechInput: "gradium", languageModel: "openai", speechOutput: "gradium" });
    expect(selectCascadeProviders({ CASCADE_TTS: "gradium" })).toEqual({
      ...defaults,
      speechOutput: "gradium",
    });
  });

  it.each([
    ["CASCADE_STT", "openai", "soniox, gradium"],
    ["CASCADE_LLM", "Gradium", "cerebras, openai"],
    ["CASCADE_TTS", "toString", "soniox, gradium"],
  ])("refuses %s=%s, naming the providers there are", (variable, named, there) => {
    expect(() => selectCascadeProviders({ [variable]: named })).toThrow(
      `${variable} names no provider: "${named}". Name one of ${there}.`,
    );
  });

  it("bind the keys of the providers chosen, each once, and no other", () => {
    expect(cascadeKeys(selectCascadeProviders({}))).toEqual(["SONIOX_API_KEY", "CEREBRAS_API_KEY"]);
    const spotCheck = selectCascadeProviders({
      CASCADE_STT: "gradium",
      CASCADE_LLM: "openai",
      CASCADE_TTS: "gradium",
    });
    expect(executionKeys("cascade", spotCheck)).toEqual(["GRADIUM_API_KEY", "OPENAI_API_KEY"]);
    expect(
      cascadeKeys(selectCascadeProviders({ CASCADE_STT: "gradium", CASCADE_LLM: "openai" })),
    ).toEqual(["GRADIUM_API_KEY", "OPENAI_API_KEY", "SONIOX_API_KEY"]);
    // The other executions keep their own.
    expect(executionKeys("realtime", spotCheck)).toEqual(["OPENAI_API_KEY"]);
    expect(executionKeys("gemini-live", spotCheck)).toEqual(["GEMINI_API_KEY"]);
  });
});

describe("the scenarios", () => {
  it("are the six every execution shares", () => {
    expect(scenarios.map((scenario) => scenario.id)).toEqual([
      "finish-with-farewell",
      "stop-mid-speech",
      "stop-while-agent-speaks",
      "time-limit-with-farewell",
      "interruption-allowed",
      "leaked-speech-ignored",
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
