/**
 * The host runs a Start on the execution its selection names, whatever its connection profile:
 * that execution refuses a profile it does not accept, so executions may share a profile, and a
 * Start naming an execution the Runtime does not declare is refused as unavailable. Each test opens
 * a real host in Node over an in-memory storage (`memoryState.testing.ts`) that serves Realtime and
 * Gemini Live, each on its stand-in at its provider's edge; every Start here is refused before any
 * provider work.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { geminiLiveStandIn } from "../../providers/geminiLive/testing/standIn.ts";
import { realtimeStandInDriver } from "../../providers/openaiRealtime/testing/standInDriver.ts";
import { createProviderLedInput } from "../../runtime/testing/providerLedSamples.ts";
import { storingDelivery } from "../../runtime/testing/storingDelivery.ts";
import type { RuntimeRefused } from "../../shared/contracts/runtime.ts";
import type { RuntimeStartRequest } from "../../shared/contracts/runtimeStart.ts";
import { declareRuntime } from "./declaration.ts";
import { hostedGeminiLiveOn } from "./executions/geminiLive.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { hostLayer, openHost } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { HostDelivery } from "./services.ts";
import { capturedWorkersLogs } from "./telemetrySink.testing.ts";

/** Realtime declared first, then Gemini Live, each on its stand-in. */
const bothExecutions = declareRuntime({
  "provider-led": [
    hostedRealtimeOn({ driver: realtimeStandInDriver }),
    hostedGeminiLiveOn({ connection: geminiLiveStandIn }),
  ],
});

/** Each execution's settings, every one, as an application names them. */
const realtimeSettings = {
  model: "gpt-realtime-2.1",
  reasoningEffort: "low",
  voice: "marin",
  speed: 1,
  inputNoiseReduction: "far_field",
  semanticVadEagerness: "low",
  maxOutputTokens: 700,
  truncation: "auto",
};

const geminiLiveSettings = {
  model: "gemini-4-live",
  voice: "Kore",
  endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
  silenceDurationMs: 2_000,
};

/** The connection each profile carries: Realtime's offer, or none for `ws-media-v1`. */
const connections = {
  "realtime-v1": {
    exchangeId: "exchange-1",
    input: { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
  },
  "ws-media-v1": { exchangeId: "exchange-1" },
} as const;

/** A Start of `execution` over `profile`, with the settings given, in English. */
function startOf(
  execution: string,
  profile: keyof typeof connections,
  executionSettings: RuntimeStartRequest["executionSettings"],
): RuntimeStartRequest {
  return {
    runId: "run-1",
    profile,
    selection: {
      conversation: { id: "provider-led", version: 1 },
      execution: { id: execution, version: 1 },
    },
    connection: connections[profile],
    execution: { agentInput: createProviderLedInput("<agent instructions>", "<finish>") },
    startupExpiresAt: Date.now() + 30_000,
    executionSettings,
    language: "en",
  };
}

/** The refusal of a Start on a fresh host serving both executions, by its status and code. */
const refusalOf = (start: RuntimeStartRequest) =>
  Effect.gen(function* () {
    const state = memoryHostState();

    const host = yield* openHost(
      state,
      hostLayer(state, {}, bothExecutions, {
        delivery: Layer.succeed(HostDelivery, storingDelivery()),
        diagnosticLog: capturedWorkersLogs().layer,
      }),
    );

    return yield* host.methods.startRun(start).pipe(
      Effect.map(() => null),
      Effect.catch(({ status, error }: RuntimeRefused) => Effect.succeed({ status, error })),
    );
  });

describe("HostRun runs a Start on the execution its selection names", () => {
  it.effect(
    "each execution refuses another's connection profile, whichever execution accepts that profile",
    () =>
      Effect.gen(function* () {
        const unavailableProfile = { status: 409, error: "connection_profile_unavailable" };

        // Gemini Live accepts `ws-media-v1`, Realtime `realtime-v1`: neither takes the Start.
        expect(yield* refusalOf(startOf("realtime", "ws-media-v1", realtimeSettings))).toEqual(
          unavailableProfile,
        );
        expect(yield* refusalOf(startOf("gemini-live", "realtime-v1", geminiLiveSettings))).toEqual(
          unavailableProfile,
        );
      }),
  );

  it.effect(
    "a Start reaches the execution its selection names, which checks its own settings",
    () =>
      Effect.gen(function* () {
        const invalidSettings = { status: 400, error: "invalid_execution_settings" };

        // Each execution refuses the other's settings: the Start reached the one it names.
        expect(yield* refusalOf(startOf("realtime", "realtime-v1", geminiLiveSettings))).toEqual(
          invalidSettings,
        );
        expect(yield* refusalOf(startOf("gemini-live", "ws-media-v1", realtimeSettings))).toEqual(
          invalidSettings,
        );
      }),
  );

  it.effect.each(["ws-media-v1", "realtime-v1"] as const)(
    "a Start naming an execution the Runtime does not declare is refused as unavailable, over %s",
    (profile) =>
      Effect.gen(function* () {
        expect(yield* refusalOf(startOf("cascade", profile, geminiLiveSettings))).toEqual({
          status: 409,
          error: "conversation_selection_unavailable",
        });
      }),
  );
});
