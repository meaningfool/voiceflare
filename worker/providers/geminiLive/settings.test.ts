import { describe, expect, it } from "vitest";
import { resolveGeminiLiveExecutionSettings } from "./settings.ts";

// Gemini Live's defaults, as the plan and the live voice suite's hesitation scenario set them.
const defaults = {
  voice: "Kore",
  endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
  silenceDurationMs: 2_000,
};

// Lab's Gemini Live settings, every one named.
const chosen = {
  voice: "Puck",
  endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
  silenceDurationMs: 800,
};

describe("Gemini Live's execution settings", () => {
  it("takes Gemini Live's defaults when the Start names none", () => {
    expect(resolveGeminiLiveExecutionSettings(undefined)).toEqual(defaults);
    expect(resolveGeminiLiveExecutionSettings({})).toEqual(defaults);
  });

  it("takes each setting the Start names, and the default of each it leaves out", () => {
    expect(resolveGeminiLiveExecutionSettings(chosen)).toEqual(chosen);
    expect(resolveGeminiLiveExecutionSettings({ voice: "Zephyr" })).toEqual({
      ...defaults,
      voice: "Zephyr",
    });
    expect(resolveGeminiLiveExecutionSettings({ silenceDurationMs: 300 })).toEqual({
      ...defaults,
      silenceDurationMs: 300,
    });
    expect(resolveGeminiLiveExecutionSettings({ silenceDurationMs: 5_000 })).toEqual({
      ...defaults,
      silenceDurationMs: 5_000,
    });
  });

  it.each([
    ["an unknown field", { ...chosen, model: "gemini-4-live" }],
    ["a pinned setting", { thinkingLevel: "HIGH" }],
    ["Realtime's voice", { voice: "marin" }],
    ["a voice in another case", { voice: "kore" }],
    ["an unknown sensitivity", { endOfSpeechSensitivity: "END_SENSITIVITY_MEDIUM" }],
    ["a silence under 300 ms", { silenceDurationMs: 299 }],
    ["a silence over 5000 ms", { silenceDurationMs: 5_001 }],
    ["a silence that is not whole", { silenceDurationMs: 1_500.5 }],
    ["a silence as text", { silenceDurationMs: "2000" }],
    ["no object", null],
    ["a list", [chosen]],
  ])("refuses %s", (_case, requested) => {
    expect(resolveGeminiLiveExecutionSettings(requested)).toBeNull();
  });
});
