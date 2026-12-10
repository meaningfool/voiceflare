import { describe, expect, it } from "vitest";
import type { GeminiLiveCommand } from "../../executions/geminiLive/messages.ts";
import { reachesGemini } from "./geminiLiveGate.ts";

const toolsOn: GeminiLiveCommand = {
  op: "tools_on",
  tools: [{ name: "finish", description: "<finish>" }],
};

describe("the voice Gate's test options at Gemini Live's edge", () => {
  it("noTools withholds the tools given after the opening, and nothing else", () => {
    expect(reachesGemini(toolsOn, { noTools: true })).toBe(false);
    expect(
      reachesGemini({ op: "prompt", text: "<opening>", purpose: "reply" }, { noTools: true }),
    ).toBe(true);
  });

  it("without the option, the tools reach Gemini", () => {
    expect(reachesGemini(toolsOn, null)).toBe(true);
    expect(reachesGemini(toolsOn, { noTools: false })).toBe(true);
  });
});
