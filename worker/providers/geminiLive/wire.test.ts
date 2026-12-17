import { describe, expect, it } from "vitest";
import { geminiTurnUsage } from "./usage.ts";
import {
  audioMessage,
  promptMessage,
  readServerFrame,
  setupMessage,
  toolResponseMessage,
  toolsOffMessage,
  toolsOnMessage,
} from "./wire.ts";

/** A server message as Gemini frames it: binary UTF-8 JSON. */
const binary = (json: string) => new TextEncoder().encode(json).buffer;

describe("Gemini Live's server frames", () => {
  it("read binary UTF-8 JSON, and an empty heartbeat as nothing", () => {
    expect(readServerFrame(binary(JSON.stringify({ setupComplete: {} })))).toEqual({
      ok: true,
      events: [{ kind: "setup_complete" }],
      kinds: ["setupComplete"],
    });
    expect(readServerFrame(binary(JSON.stringify({})))).toEqual({
      ok: true,
      events: [],
      kinds: [],
    });
  });

  it("order what one message holds as it acts: the transcript delta before the audio it rides on, the turn's end with its account", () => {
    const read = readServerFrame(
      binary(
        JSON.stringify({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: "AAAA" } }] },
            outputTranscription: { text: "Hello" },
            turnComplete: true,
          },
          usageMetadata: { promptTokenCount: 3 },
        }),
      ),
    );

    expect(read.ok && read.events.map((event) => event.kind)).toEqual([
      "output_transcript",
      "audio",
      "turn_complete",
    ]);
  });

  it("read the participant's speech, a tool call, a cut and a goAway", () => {
    const read = (json: string) => readServerFrame(binary(json));

    expect(read(JSON.stringify({ voiceActivity: { type: "ACTIVITY_START" } }))).toMatchObject({
      events: [{ kind: "activity_start" }],
    });
    expect(
      read(
        JSON.stringify({
          serverContent: { inputTranscription: { text: "Hi." } },
          voiceActivity: { type: "ACTIVITY_END" },
        }),
      ),
    ).toMatchObject({
      events: [{ kind: "input_transcript", text: "Hi." }, { kind: "activity_end" }],
    });
    expect(
      read(JSON.stringify({ toolCall: { functionCalls: [{ id: "fc_1", name: "finish" }] } })),
    ).toMatchObject({
      events: [{ kind: "tool_call", id: "fc_1", name: "finish" }],
    });
    expect(read(JSON.stringify({ serverContent: { interrupted: true } }))).toMatchObject({
      events: [{ kind: "interrupted" }],
    });
    expect(read(JSON.stringify({ goAway: { timeLeft: "10s" } }))).toMatchObject({
      events: [{ kind: "go_away" }],
    });
  });

  it("refuse a frame that is not JSON", () => {
    expect(readServerFrame(new TextEncoder().encode("not json").buffer)).toEqual({ ok: false });
    expect(readServerFrame(42)).toEqual({ ok: false });
  });

  it.each(["!!!", "AAAAA", "AA=A", "\u00e9AAA"])(
    "refuse a frame whole when its audio is not base64: %s",
    (data) => {
      const frame = {
        setupComplete: {},
        serverContent: {
          outputTranscription: { text: "Hello" },
          modelTurn: { parts: [{ inlineData: { data: "AAAA" } }, { inlineData: { data } }] },
          interrupted: true,
          turnComplete: true,
        },
        toolCall: { functionCalls: [{ id: "fc_1", name: "finish" }] },
        goAway: {},
      };

      expect(readServerFrame(binary(JSON.stringify(frame)))).toEqual({ ok: false });
    },
  );
});

describe("Gemini Live's client messages", () => {
  it("set the session up with the pinned model, thinking, voice, language and turn handling, the instructions as they are and no tools", () => {
    expect(
      setupMessage({
        instructions: "<instructions>",
        voiceName: "Kore",
        languageCode: "fr-FR",
        turns: {
          activityHandling: "NO_INTERRUPTION",
          endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
          silenceDurationMs: 2_000,
        },
      }),
    ).toEqual({
      setup: {
        model: "models/gemini-4-live",
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } },
            languageCode: "fr-FR",
          },
          thinkingConfig: { thinkingLevel: "MINIMAL" },
        },
        systemInstruction: { parts: [{ text: "<instructions>" }] },
        realtimeInputConfig: {
          automaticActivityDetection: {
            endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
            silenceDurationMs: 2_000,
          },
          activityHandling: "NO_INTERRUPTION",
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    });
  });

  it("give the tools mid-call as BLOCKING declarations in the wrapped list", () => {
    expect(toolsOnMessage([{ name: "finish", description: "<finish>" }])).toEqual({
      contextUpdate: {
        tools: {
          tools: [
            {
              functionDeclarations: [
                { name: "finish", description: "<finish>", behavior: "BLOCKING" },
              ],
            },
          ],
        },
      },
    });
  });

  it("remove the tools with the wrapped list, prompt with a completed user turn and answer a call", () => {
    expect(toolsOffMessage).toEqual({ contextUpdate: { tools: { tools: [] } } });
    expect(promptMessage("Say it.")).toEqual({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "Say it." }] }],
        turnComplete: true,
      },
    });
    expect(toolResponseMessage("fc_1", "finish")).toEqual({
      toolResponse: {
        functionResponses: [{ id: "fc_1", name: "finish", response: { result: "ok" } }],
      },
    });
  });

  it("send the participant's 16 kHz PCM as base64", () => {
    expect(audioMessage(new Uint8Array([0, 1, 2]))).toEqual({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AAEC" } },
    });
  });
});

describe("Gemini Live's usage", () => {
  it("reads a turn's account by kind, leaving out what is zero", () => {
    expect(
      geminiTurnUsage({
        promptTokenCount: 300,
        responseTokenCount: 95,
        thoughtsTokenCount: 42,
        promptTokensDetails: [
          { modality: "TEXT", tokenCount: 200 },
          { modality: "AUDIO", tokenCount: 100 },
        ],
        responseTokensDetails: [{ modality: "AUDIO", tokenCount: 95 }],
      }).map(({ measure, quantity }) => [measure, quantity]),
    ).toEqual([
      ["context_input_text", 200],
      ["context_input_audio", 100],
      ["output_audio", 95],
      ["thoughts", 42],
    ]);
  });
});
