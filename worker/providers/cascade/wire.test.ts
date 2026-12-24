/**
 * Cascade's providers' messages, read and written as their wires carry them: Soniox's
 * speech-to-text tokens, its text-to-speech audio with character timestamps grouped into words,
 * and Cerebras's request and streamed chunks; and the settings a Start may give them.
 */
import { describe, expect, it } from "vitest";
import { cerebrasRequestBody, readCompletionData } from "./cerebrasWire.ts";
import {
  cascadeModelSummary,
  cascadeRecommendedSettings,
  cerebrasDecisionRecommended,
  cerebrasRecommended,
  decodeCascadeExecutionSettings,
  gradiumSpeechInputRecommended,
  gradiumSpeechOutputRecommended,
  openaiDecisionRecommended,
  openaiRecommended,
  sonioxSpeechInputRecommended,
  sonioxSpeechOutputRecommended,
  typesafeDecisionRecommended,
} from "./settings.ts";
import {
  readRecognitionMessage,
  readSynthesisMessage,
  sonioxRecognitionConfiguration,
  sonioxSynthesisConfiguration,
  wordGrouper,
} from "./sonioxWire.ts";

const token = (text: string, final: boolean) => ({ text, is_final: final, start_ms: 0 });

describe("Soniox's speech-to-text messages", () => {
  it("configures a stream with pcm_s16le at 16 kHz, the Run's language and the turn detection", () => {
    expect(sonioxRecognitionConfiguration(sonioxSpeechInputRecommended, "fr")).toEqual({
      model: "stt-rt-v6",
      audio_format: "pcm_s16le",
      sample_rate: 16_000,
      num_channels: 1,
      language_hints: ["fr"],
      enable_endpoint_detection: true,
      endpoint_sensitivity: -0.3,
      max_endpoint_delay_ms: 3_000,
      endpoint_latency_adjustment_level: 0,
    });
  });

  it("reads final words, the turn's end, a finalization and what Soniox hears so far, in order", () => {
    const message = JSON.stringify({
      tokens: [
        token("Hel", true),
        token("lo", true),
        token("<end>", true),
        token(" Next", true),
        token("<fin>", true),
        token(" may", false),
        token("be", false),
      ],
      final_audio_proc_ms: 760,
    });

    expect(readRecognitionMessage(message)).toEqual({
      ok: true,
      finished: false,
      pieces: [
        { kind: "final", text: "Hello" },
        { kind: "endpoint" },
        { kind: "final", text: " Next" },
        { kind: "finalized" },
        { kind: "provisional", text: " maybe" },
      ],
    });
  });

  it("reads Soniox's error under its type, and refuses a message it does not know", () => {
    expect(
      readRecognitionMessage(
        JSON.stringify({ tokens: [], error_code: 503, error_type: "service_unavailable" }),
      ),
    ).toEqual({ ok: false, code: "soniox_service_unavailable" });
    expect(readRecognitionMessage("{")).toEqual({ ok: false, code: "soniox_message_unreadable" });
    expect(readRecognitionMessage(JSON.stringify({ tokens: [], finished: true }))).toEqual({
      ok: true,
      pieces: [],
      finished: true,
    });
  });
});

describe("Soniox's text-to-speech messages", () => {
  it("configures a stream with pcm_s16le at 24 kHz, the voice, the Run's language and timestamps", () => {
    expect(sonioxSynthesisConfiguration(sonioxSpeechOutputRecommended, "en")).toEqual({
      stream_id: "cascade-output",
      model: "tts-rt-v2",
      language: "en",
      voice: "Adrian",
      audio_format: "pcm_s16le",
      sample_rate: 24_000,
      return_timestamps: true,
    });
  });

  it("reads audio with its end flag and character timestamps in milliseconds", () => {
    const message = JSON.stringify({
      stream_id: "cascade-output",
      audio: btoa(String.fromCharCode(1, 2, 3, 4)),
      audio_end: true,
      timestamps: {
        characters: ["H", "i"],
        character_start_times_seconds: [0, 0.1],
        character_end_times_seconds: [0.1, 0.25],
      },
    });

    expect(readSynthesisMessage(message)).toEqual({
      kind: "audio",
      streamId: "cascade-output",
      pcm: new Uint8Array([1, 2, 3, 4]),
      end: true,
      characters: [
        { character: "H", startMs: 0, endMs: 100 },
        { character: "i", startMs: 100, endMs: 250 },
      ],
    });
  });

  it("reads the stream's end sent with no audio of its own as empty audio, and a termination as none", () => {
    expect(
      readSynthesisMessage(JSON.stringify({ stream_id: "cascade-output", audio_end: true })),
    ).toEqual({
      kind: "audio",
      streamId: "cascade-output",
      pcm: new Uint8Array([]),
      end: true,
      characters: [],
    });
    expect(
      readSynthesisMessage(
        JSON.stringify({ stream_id: "cascade-output", audio_end: true, terminated: true }),
      ),
    ).toEqual({ kind: "terminated", streamId: "cascade-output" });
  });

  it("reads the stream's termination and its errors", () => {
    expect(
      readSynthesisMessage(JSON.stringify({ stream_id: "cascade-output", terminated: true })),
    ).toEqual({ kind: "terminated", streamId: "cascade-output" });
    expect(
      readSynthesisMessage(
        JSON.stringify({
          stream_id: "cascade-output",
          error_code: 408,
          error_type: "request_timeout",
        }),
      ),
    ).toEqual({ kind: "error", code: "soniox_request_timeout" });
    expect(readSynthesisMessage(JSON.stringify({ audio: 3 }))).toEqual({
      kind: "error",
      code: "soniox_message_unreadable",
    });
  });

  it("groups characters into words across messages, each closed at whitespace or at the end", () => {
    const grouper = wordGrouper();
    const timed = (text: string, fromMs: number) =>
      text.split("").map((character, index) => ({
        character,
        startMs: fromMs + index * 50,
        endMs: fromMs + (index + 1) * 50,
      }));

    expect(grouper.add(timed("Hello th", 0))).toEqual([{ text: "Hello", startMs: 0, endMs: 250 }]);
    expect(grouper.add(timed("ere, you", 400))).toEqual([
      { text: "there,", startMs: 300, endMs: 600 },
    ]);
    expect(grouper.flush()).toEqual([{ text: "you", startMs: 650, endMs: 800 }]);
    expect(grouper.flush()).toEqual([]);
  });
});

describe("Cerebras's Chat Completions", () => {
  it("asks with the instructions, the conversation, the tools and an effort-scaled cap", () => {
    const body = cerebrasRequestBody(cerebrasRecommended, {
      instructions: "<instructions>",
      history: [
        { role: "agent", text: "Hello." },
        { role: "participant", text: "Hi." },
      ],
      tools: [{ name: "finish", description: "<finish>" }],
    });

    expect(body).toEqual({
      model: "qwen-3.8-27b",
      stream: true,
      messages: [
        { role: "system", content: "<instructions>" },
        { role: "assistant", content: "Hello." },
        { role: "user", content: "Hi." },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "finish",
            description: "<finish>",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
      reasoning_effort: "none",
      max_completion_tokens: 1_024,
    });
  });

  it("asks the opening, which offers no tools, with an empty user turn while the participant said nothing, and sends no tools", () => {
    const body = cerebrasRequestBody(
      { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "high" },
      { instructions: "<instructions>", history: [], tools: [] },
    );

    expect(body).not.toHaveProperty("tools");
    expect(body.messages).toEqual([
      { role: "system", content: "<instructions>" },
      { role: "user", content: "" },
    ]);
    expect(body.max_completion_tokens).toBe(4_096);
  });

  it("follows an opening the model already said with the empty user turn while the participant said nothing", () => {
    const body = cerebrasRequestBody(cerebrasRecommended, {
      instructions: "<instructions>",
      history: [{ role: "agent", text: "Hello." }],
      tools: [],
    });

    expect(body.messages).toEqual([
      { role: "system", content: "<instructions>" },
      { role: "assistant", content: "Hello." },
      { role: "user", content: "" },
    ]);
  });

  it("reads a chunk's text, whole tool calls, finish reason and usage, and the end marker", () => {
    expect(
      readCompletionData(
        JSON.stringify({
          model: "qwen-3.8-27b",
          choices: [
            {
              delta: {
                content: "Bye.",
                tool_calls: [{ id: "call-1", function: { name: "finish", arguments: "{}" } }],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 9 },
        }),
      ),
    ).toEqual({
      kind: "chunk",
      model: "qwen-3.8-27b",
      content: "Bye.",
      toolCalls: [{ callId: "call-1", name: "finish" }],
      finishReason: "tool_calls",
      usage: { inputTokens: 120, outputTokens: 9 },
    });
    expect(readCompletionData("[DONE]")).toEqual({ kind: "done" });
    expect(readCompletionData("{}")).toBeNull();
  });
});

describe("Cascade's execution settings", () => {
  it("takes every setting of every part, and names their providers and models together", () => {
    const settings = decodeCascadeExecutionSettings(cascadeRecommendedSettings, false);

    expect(settings).toEqual(cascadeRecommendedSettings);
    expect(cascadeModelSummary(cascadeRecommendedSettings)).toBe(
      "soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · soniox/tts-rt-v2",
    );
  });

  it("takes each part's second provider, Gradium's speech and OpenAI's model, at its own settings", () => {
    const second = {
      speechInput: gradiumSpeechInputRecommended,
      languageModel: openaiRecommended,
      speechOutput: gradiumSpeechOutputRecommended,
    };

    expect(decodeCascadeExecutionSettings(second, false)).toEqual(second);
    expect(cascadeModelSummary(second)).toBe(
      "gradium/default · openai/gpt-5.4-mini-2026-03-17 · gradium/default",
    );
    // Any part on either provider.
    expect(
      decodeCascadeExecutionSettings(
        {
          ...cascadeRecommendedSettings,
          speechOutput: second.speechOutput,
        },
        false,
      ),
    ).toEqual({ ...cascadeRecommendedSettings, speechOutput: second.speechOutput });
  });

  const { speechOutput: _left, ...withoutSpeechOutput } = cascadeRecommendedSettings;

  it.each([
    ["a part left out", withoutSpeechOutput],
    [
      "a setting left out",
      {
        ...cascadeRecommendedSettings,
        languageModel: { provider: "cerebras", model: "qwen-3.8-27b" },
      },
    ],
    [
      "a field no provider declares",
      {
        ...cascadeRecommendedSettings,
        speechOutput: { ...cascadeRecommendedSettings.speechOutput, speed: 1 },
      },
    ],
    [
      "an effort Cerebras does not take",
      {
        ...cascadeRecommendedSettings,
        languageModel: { ...cascadeRecommendedSettings.languageModel, reasoningEffort: "xhigh" },
      },
    ],
    [
      "a voice Soniox does not list",
      {
        ...cascadeRecommendedSettings,
        speechOutput: { ...cascadeRecommendedSettings.speechOutput, voice: "Nobody" },
      },
    ],
    [
      "an endpoint delay out of range",
      {
        ...cascadeRecommendedSettings,
        speechInput: { ...cascadeRecommendedSettings.speechInput, maxEndpointDelayMs: 4_000 },
      },
    ],
    [
      "another provider's settings",
      {
        ...cascadeRecommendedSettings,
        speechInput: { ...cascadeRecommendedSettings.speechInput, provider: "gradium" },
      },
    ],
    [
      "a delay Gradium does not list",
      {
        ...cascadeRecommendedSettings,
        speechInput: { ...gradiumSpeechInputRecommended, delayInFrames: 9 },
      },
    ],
    [
      "a turn threshold above 1",
      {
        ...cascadeRecommendedSettings,
        speechInput: { ...gradiumSpeechInputRecommended, turnThreshold: 1.5 },
      },
    ],
    [
      "an output cap for OpenAI",
      {
        ...cascadeRecommendedSettings,
        languageModel: { ...openaiRecommended, maxOutputTokens: 1_000 },
      },
    ],
    [
      "a voice Gradium does not offer",
      {
        ...cascadeRecommendedSettings,
        speechOutput: { ...gradiumSpeechOutputRecommended, voice: "Adrian" },
      },
    ],
    [
      "a provider Cascade does not have",
      {
        ...cascadeRecommendedSettings,
        languageModel: { provider: "anthropic", model: "x", reasoningEffort: "none" },
      },
    ],
  ])("refuses %s", (_case, requested) => {
    expect(decodeCascadeExecutionSettings(requested, false)).toBeNull();
  });

  it("takes a decision model only for a conversation that observes, on Cerebras or OpenAI, and names it among the parts", () => {
    const observing = { ...cascadeRecommendedSettings, decisionModel: cerebrasDecisionRecommended };
    const mixed = { ...cascadeRecommendedSettings, decisionModel: openaiDecisionRecommended };

    expect(decodeCascadeExecutionSettings(observing, true)).toEqual(observing);
    expect(decodeCascadeExecutionSettings(mixed, true)).toEqual(mixed);
    expect(cascadeModelSummary(mixed)).toBe(
      "soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · openai/gpt-5.4-mini-2026-03-17 · soniox/tts-rt-v2",
    );
    // Provider-led takes no decision model; ordered steps needs one.
    expect(decodeCascadeExecutionSettings(observing, false)).toBeNull();
    expect(decodeCascadeExecutionSettings(cascadeRecommendedSettings, true)).toBeNull();
  });

  it("takes TypeSafe's Jev as the decision model at any threshold from 0 to 1, recommending 0.5, and names it among the parts", () => {
    const jev = { ...cascadeRecommendedSettings, decisionModel: typesafeDecisionRecommended };

    expect(typesafeDecisionRecommended).toEqual({
      provider: "typesafe",
      model: "jev-latest",
      threshold: 0.5,
    });

    for (const threshold of [0, 0.25, 0.5, 0.875, 1]) {
      const settings = {
        ...cascadeRecommendedSettings,
        decisionModel: { ...typesafeDecisionRecommended, threshold },
      };

      expect(decodeCascadeExecutionSettings(settings, true)).toEqual(settings);
    }

    expect(cascadeModelSummary(jev)).toBe(
      "soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · typesafe/jev-latest · soniox/tts-rt-v2",
    );
    expect(decodeCascadeExecutionSettings(jev, false)).toBeNull();
  });

  it.each([
    ["Cerebras at low", { ...cerebrasDecisionRecommended, reasoningEffort: "low" }],
    ["OpenAI at minimal", { ...openaiDecisionRecommended, reasoningEffort: "minimal" }],
    ["OpenAI at low", { ...openaiDecisionRecommended, reasoningEffort: "low" }],
    ["no reasoning effort", { provider: "cerebras", model: "qwen-3.8-27b" }],
    ["an output cap", { ...cerebrasDecisionRecommended, maxCompletionTokens: 64 }],
    ["Gradium", { provider: "gradium", model: "default", reasoningEffort: "none" }],
    ["TypeSafe with no threshold", { provider: "typesafe", model: "jev-latest" }],
    ["TypeSafe below 0", { ...typesafeDecisionRecommended, threshold: -0.1 }],
    ["TypeSafe past 1", { ...typesafeDecisionRecommended, threshold: 1.5 }],
    ["TypeSafe with a threshold as text", { ...typesafeDecisionRecommended, threshold: "0.5" }],
    ["TypeSafe's preview model", { ...typesafeDecisionRecommended, model: "jev-preview" }],
    [
      "TypeSafe with a reasoning effort",
      { ...typesafeDecisionRecommended, reasoningEffort: "none" },
    ],
    ["Cerebras with a threshold", { ...cerebrasDecisionRecommended, threshold: 0.5 }],
  ])("refuses a decision model %s", (_case, decisionModel) => {
    expect(
      decodeCascadeExecutionSettings({ ...cascadeRecommendedSettings, decisionModel }, true),
    ).toBeNull();
  });
});
