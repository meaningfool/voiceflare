/**
 * Test support: fakes of Cascade's drivers. The real ones hold the browser's media attachment and the provider
 * streams, send each command as its provider operation and deliver what comes back to the inbox
 * as raw messages; turn detection is the speech-input provider's. They decide nothing and never
 * sequence (R9). These fakes build the message sequences a real driver delivers,
 * recorded in the shapes of package 7's Cascade kit, which tests feed to the inbox.
 *
 * Piece: executions/cascade (test support)
 * Implements: none
 * I/O: the real drivers own the media socket, Soniox STT and TTS and OpenAI Responses; these
 * fakes only build the messages those drivers deliver.
 * Plan: ../../../../docs/plans/runtime-target-design.md#vocabulary
 */
import type { CascadeCommand, CascadeRaw, ReleaseStatus } from "./messages.ts";

export type RecordedToolCall = Readonly<{ callId: string; name: string }>;

/** The session driver: media attached and providers connected. */
export function connected(sessionId: string): readonly CascadeRaw[] {
  return [{ driver: "session", type: "connected", sessionId }];
}

/** The model driver: one streamed response, its text pieces, its tool calls, its end. */
export function modelReply(
  responseId: string,
  pieces: readonly string[],
  toolCalls: readonly RecordedToolCall[] = [],
): readonly CascadeRaw[] {
  return [
    ...pieces.map((text): CascadeRaw => ({ driver: "model", type: "text", responseId, text })),
    ...toolCalls.map(({ callId, name }): CascadeRaw => ({
      driver: "model",
      type: "tool_call",
      responseId,
      callId,
      name,
      arguments: "{}",
    })),
    { driver: "model", type: "completed", responseId },
  ];
}

/** The output driver: the output's first audio at the browser, then its delivered end. */
export function delivered(outputId: string, playbackEndsAt: number): readonly CascadeRaw[] {
  return [
    { driver: "output", type: "delivery_started", outputId },
    { driver: "output", type: "delivery_stopped", outputId, playbackEndsAt },
  ];
}

/**
 * The speech-input driver: an utterance's start, its final text, its end of turn. The real driver
 * reports no speech started while package 7's non-interruptible microphone is kept (D9); the
 * fakes keep it, so the core's handling of it (X3) stays exercised.
 */
export function participantTurn(pieces: readonly string[]): readonly CascadeRaw[] {
  return [...participantSpeech(pieces), { driver: "speech_input", type: "turn_ended" }];
}

/** An utterance still going: its start and its final text so far, no end of turn yet. */
export function participantSpeech(pieces: readonly string[]): readonly CascadeRaw[] {
  return [
    { driver: "speech_input", type: "speech_started" },
    ...pieces.map((text): CascadeRaw => ({
      driver: "speech_input",
      type: "transcript",
      text,
      final: true,
    })),
  ];
}

/** The speech-input driver's answer to a finalization: what it settled, then `<fin>`. */
export function finalized(pieces: readonly string[] = []): readonly CascadeRaw[] {
  return [
    ...pieces.map((text): CascadeRaw => ({
      driver: "speech_input",
      type: "transcript",
      text,
      final: true,
    })),
    { driver: "speech_input", type: "finalized" },
  ];
}

export function discarded(): readonly CascadeRaw[] {
  return [{ driver: "speech_input", type: "discarded" }];
}

/** The output driver's answer to a cancel or stop: the browser cleared the output. */
export function cleared(outputId: string | null): readonly CascadeRaw[] {
  return [{ driver: "output", type: "cleared", outputId }];
}

export function released(status: ReleaseStatus = "ok", timedOut = false): readonly CascadeRaw[] {
  return [{ driver: "session", type: "released", status, timedOut }];
}

/** The session driver holds no session for the command: it reached no provider. */
export function unavailable(command: CascadeCommand): readonly CascadeRaw[] {
  return [{ driver: "session", type: "unavailable", command }];
}

/** The speech-input driver opened the listening opportunity. */
export function listening(opportunityId: string): readonly CascadeRaw[] {
  return [{ driver: "speech_input", type: "listening", opportunityId }];
}

/** Who serves each Cascade component in these recordings: placeholders. */
export const providers = {
  speechInput: { provider: "<stt provider>", model: "<stt model>" },
  languageModel: { provider: "<model provider>", model: "<model>" },
  speechOutput: { provider: "<tts provider>", model: "<tts model>" },
} as const;

/** The opportunity closed, having forwarded this much participant audio. */
export function listeningUsage(opportunityId: string, audioMs: number): readonly CascadeRaw[] {
  return [
    { driver: "speech_input", type: "usage", opportunityId, ...providers.speechInput, audioMs },
  ];
}

/** The model's account of a response's tokens. */
export function modelUsage(
  responseId: string,
  inputTokens: number,
  outputTokens: number,
): readonly CascadeRaw[] {
  return [
    {
      driver: "model",
      type: "usage",
      responseId,
      ...providers.languageModel,
      inputTokens,
      outputTokens,
    },
  ];
}

/** The output driver is done with an output: the text it synthesized and the audio delivered. */
export function outputUsage(
  outputId: string,
  characters: number,
  audioMs: number,
): readonly CascadeRaw[] {
  return [
    { driver: "output", type: "usage", outputId, ...providers.speechOutput, characters, audioMs },
  ];
}
