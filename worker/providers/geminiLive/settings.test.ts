import { describe, expect, it } from "vitest";
import { decodeGeminiLiveExecutionSettings, geminiLiveRecommendedSettings } from "./settings.ts";

// Gemini Live's settings as Lab's panel sends them, every one named.
const chosen = {
  model: "gemini-4-live",
  voice: "Puck",
  endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
  silenceDurationMs: 800,
};

describe("Gemini Live's execution settings", () => {
  it("takes every setting the Start names, within its bounds", () => {
    expect(decodeGeminiLiveExecutionSettings(chosen)).toEqual(chosen);
    expect(decodeGeminiLiveExecutionSettings({ ...chosen, silenceDurationMs: 300 })).toEqual({
      ...chosen,
      silenceDurationMs: 300,
    });
    expect(decodeGeminiLiveExecutionSettings({ ...chosen, silenceDurationMs: 5_000 })).toEqual({
      ...chosen,
      silenceDurationMs: 5_000,
    });
  });

  it("recommends the voice Kore, low sensitivity and 2 s of silence, so a 1.5 s hesitation ends no turn", () => {
    expect(geminiLiveRecommendedSettings).toEqual({
      model: "gemini-4-live",
      voice: "Kore",
      endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
      silenceDurationMs: 2_000,
    });
    // What the catalog recommends, a Start may send as it is.
    expect(decodeGeminiLiveExecutionSettings(geminiLiveRecommendedSettings)).toEqual(
      geminiLiveRecommendedSettings,
    );
  });

  // Runtime never picks a setting on the caller's behalf: each one left out refuses the Start.
  it.each(Object.keys(chosen))("refuses settings that leave out %s", (setting) => {
    expect(
      decodeGeminiLiveExecutionSettings(
        Object.fromEntries(Object.entries(chosen).filter(([name]) => name !== setting)),
      ),
    ).toBeNull();
  });

  it.each([
    ["no settings", {}],
    ["an unknown field", { ...chosen, thinkingLevel: "HIGH" }],
    ["another model", { ...chosen, model: "gemini-2.5-flash" }],
    ["Realtime's voice", { ...chosen, voice: "marin" }],
    ["a voice in another case", { ...chosen, voice: "kore" }],
    ["an unknown sensitivity", { ...chosen, endOfSpeechSensitivity: "END_SENSITIVITY_MEDIUM" }],
    ["a silence under 300 ms", { ...chosen, silenceDurationMs: 299 }],
    ["a silence over 5000 ms", { ...chosen, silenceDurationMs: 5_001 }],
    ["a silence that is not whole", { ...chosen, silenceDurationMs: 1_500.5 }],
    ["a silence as text", { ...chosen, silenceDurationMs: "2000" }],
    ["no object", null],
    ["a list", [chosen]],
  ])("refuses %s", (_case, requested) => {
    expect(decodeGeminiLiveExecutionSettings(requested)).toBeNull();
  });
});
