import { describe, expect, it } from "vitest";
import {
  cascadeKeys,
  cascadeProvidersName,
  executionKeys,
  scenarioOfTags,
  scenarios,
  scenariosOf,
  scenarioTags,
  selectCascadeProviders,
  selectDecisionThreshold,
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
  // The default run stays on Soniox, Cerebras and Soniox, deciding on Cerebras, so that paid runs
  // do not multiply across combinations; a manual spot-check names another provider for a part.
  it("are Soniox, Cerebras and Soniox, deciding on Cerebras, unless a part's variable names another, unset or empty", () => {
    const defaults = {
      speechInput: "soniox",
      languageModel: "cerebras",
      decisionModel: "cerebras",
      speechOutput: "soniox",
    };

    expect(selectCascadeProviders({})).toEqual(defaults);
    expect(
      selectCascadeProviders({
        CASCADE_STT: "",
        CASCADE_LLM: "",
        CASCADE_DECISION_MODEL: "",
        CASCADE_TTS: "",
      }),
    ).toEqual(defaults);
    expect(
      selectCascadeProviders({
        CASCADE_STT: "gradium",
        CASCADE_LLM: "openai",
        CASCADE_TTS: "gradium",
      }),
    ).toEqual({
      speechInput: "gradium",
      languageModel: "openai",
      decisionModel: "cerebras",
      speechOutput: "gradium",
    });
    // Cerebras speaks and OpenAI decides.
    expect(selectCascadeProviders({ CASCADE_DECISION_MODEL: "openai" })).toEqual({
      ...defaults,
      decisionModel: "openai",
    });
    expect(selectCascadeProviders({ CASCADE_TTS: "gradium" })).toEqual({
      ...defaults,
      speechOutput: "gradium",
    });
  });

  it.each([
    ["CASCADE_STT", "openai", "soniox, gradium"],
    ["CASCADE_LLM", "Gradium", "cerebras, openai"],
    ["CASCADE_TTS", "toString", "soniox, gradium"],
    ["CASCADE_DECISION_MODEL", "jev", "cerebras, openai, typesafe"],
  ])("refuses %s=%s, naming the providers there are", (variable, named, there) => {
    expect(() => selectCascadeProviders({ [variable]: named })).toThrow(
      `${variable} names no provider: "${named}". Name one of ${there}.`,
    );
  });

  it("bind the keys of the providers chosen, the decision model's included, each once, and no other", () => {
    expect(cascadeKeys(selectCascadeProviders({}))).toEqual(["SONIOX_API_KEY", "CEREBRAS_API_KEY"]);
    const spotCheck = selectCascadeProviders({
      CASCADE_STT: "gradium",
      CASCADE_LLM: "openai",
      CASCADE_DECISION_MODEL: "openai",
      CASCADE_TTS: "gradium",
    });
    expect(executionKeys("cascade", spotCheck)).toEqual(["GRADIUM_API_KEY", "OPENAI_API_KEY"]);
    expect(
      cascadeKeys(selectCascadeProviders({ CASCADE_STT: "gradium", CASCADE_LLM: "openai" })),
    ).toEqual(["GRADIUM_API_KEY", "OPENAI_API_KEY", "CEREBRAS_API_KEY", "SONIOX_API_KEY"]);
    // The mixed run: Cerebras speaks, OpenAI decides, and both keys bind.
    const mixed = selectCascadeProviders({
      CASCADE_LLM: "cerebras",
      CASCADE_DECISION_MODEL: "openai",
    });
    expect(executionKeys("cascade", mixed)).toEqual([
      "SONIOX_API_KEY",
      "CEREBRAS_API_KEY",
      "OPENAI_API_KEY",
    ]);
    expect(cascadeProvidersName(mixed)).toBe("soniox/cerebras/soniox, decision model openai");
    // TypeSafe's Jev decides: its key binds beside the speaking parts', and only then.
    const jev = selectCascadeProviders({ CASCADE_DECISION_MODEL: "typesafe" });
    expect(jev).toEqual({
      speechInput: "soniox",
      languageModel: "cerebras",
      decisionModel: "typesafe",
      speechOutput: "soniox",
    });
    expect(executionKeys("cascade", jev)).toEqual([
      "SONIOX_API_KEY",
      "CEREBRAS_API_KEY",
      "TYPESAFE_API_KEY",
    ]);
    expect(cascadeProvidersName(jev)).toBe("soniox/cerebras/soniox, decision model typesafe");
    // The other executions keep their own.
    expect(executionKeys("realtime", spotCheck)).toEqual(["OPENAI_API_KEY"]);
    expect(executionKeys("gemini-live", spotCheck)).toEqual(["GEMINI_API_KEY"]);
  });
});

describe("TypeSafe's threshold", () => {
  const jev = selectCascadeProviders({ CASCADE_DECISION_MODEL: "typesafe" });

  it("is the catalog's recommended one unless CASCADE_DECISION_THRESHOLD names another, from 0 to 1", () => {
    expect(selectDecisionThreshold({}, jev)).toBeNull();
    expect(selectDecisionThreshold({ CASCADE_DECISION_THRESHOLD: "" }, jev)).toBeNull();

    for (const [named, threshold] of [
      ["0", 0],
      ["0.35", 0.35],
      ["1", 1],
    ] as const)
      expect(selectDecisionThreshold({ CASCADE_DECISION_THRESHOLD: named }, jev)).toBe(threshold);
  });

  it.each(["-0.1", "1.5", "half", " ", "NaN", "Infinity"])(
    "refuses CASCADE_DECISION_THRESHOLD=%s before anything starts",
    (named) => {
      expect(() => selectDecisionThreshold({ CASCADE_DECISION_THRESHOLD: named }, jev)).toThrow(
        `CASCADE_DECISION_THRESHOLD names no threshold: "${named}". Name a number from 0 to 1.`,
      );
    },
  );

  it("is refused for a decision model that takes none, which does not need TypeSafe's key", () => {
    expect(() =>
      selectDecisionThreshold({ CASCADE_DECISION_THRESHOLD: "0.6" }, selectCascadeProviders({})),
    ).toThrow(
      "CASCADE_DECISION_THRESHOLD sets TypeSafe's threshold, but the decision model is cerebras. Set CASCADE_DECISION_MODEL=typesafe, or unset CASCADE_DECISION_THRESHOLD.",
    );
  });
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

  it("are the six every execution shares, and ordered steps' two on Cascade alone", () => {
    expect(scenariosOf("realtime").map((scenario) => scenario.id)).toEqual(shared);
    expect(scenariosOf("gemini-live").map((scenario) => scenario.id)).toEqual(shared);
    expect(scenariosOf("cascade").map((scenario) => scenario.id)).toEqual([
      ...shared,
      "ordered-steps-progression",
      "ordered-steps-early-stop",
    ]);
    // Ordered steps runs on the ordinary Runtime: no Gate keeps a tool from its replies.
    expect(
      scenariosOf("cascade")
        .filter((scenario) => scenario.id.startsWith("ordered-steps"))
        .map((scenario) => scenario.runtime),
    ).toEqual(["tools", "tools"]);
  });

  it.each(scenariosOf("cascade"))(
    "tag $id's test with its execution, Runtime and id",
    (scenario) => {
      const tags = scenarioTags("cascade", scenario);

      expect(tags).toEqual(["@cascade", `@${scenario.runtime}`, `@${scenario.id}`]);
      expect(scenarioOfTags(tags)).toEqual({ execution: "cascade", scenario });
    },
  );

  it("read no ordered-steps scenario from a test tagged with Realtime or Gemini Live", () => {
    const orderedSteps = scenarios.filter((scenario) => scenario.id.startsWith("ordered-steps"));

    for (const scenario of orderedSteps) {
      expect(scenarioOfTags(["@realtime", "@tools", `@${scenario.id}`])).toBeUndefined();
      expect(scenarioOfTags(["@gemini-live", "@tools", `@${scenario.id}`])).toBeUndefined();
    }
  });

  it("read no scenario from a test tagged with no execution", () => {
    expect(scenarioOfTags(["@gate", "@stop-mid-speech"])).toBeUndefined();
  });
});
