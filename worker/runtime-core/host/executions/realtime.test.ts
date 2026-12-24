/**
 * Realtime's side connection under the host's own clock: the platform calls the connection's
 * listeners outside any Effect, and what they record must still be stamped by the clock the host
 * runs with, here a `TestClock` far from the platform's. Also a Start whose offer is longer than
 * Runtime reads, or offers anything but audio, which is refused before OpenAI is reached. The host
 * runs in Node over an in-memory SQLite storage (`memoryState.testing.ts`); OpenAI's call and side
 * connection are stand-ins, and so is the application's delivery.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import type { ProviderWebSocket } from "../../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import {
  realtimeTestDriver,
  type ProviderSocketEvent,
} from "../../../providers/openaiRealtime/testing/testDriver.ts";
import { providerSuccess } from "../../../runtime/providerOutcomes.ts";
import { realtimeRecommendedSettings } from "../../../providers/openaiRealtime/settings.ts";
import { createProviderLedInput } from "../../../runtime/testing/providerLedSamples.ts";
import { declareRuntime } from "../declaration.ts";
import { RunDiagnosticLog } from "../diagnosticLog.ts";
import { hostLayer, openHost } from "../hostLayer.ts";
import { hostedRealtimeOn } from "./realtime.ts";
import {
  applicationDeliveryTarget,
  type HostedStartRequest,
} from "../../../shared/contracts/runtimeDelivery.ts";
import { memoryHostState } from "../memoryState.testing.ts";
import { HostDelivery } from "../services.ts";
import { storingDelivery } from "../../../runtime/testing/storingDelivery.ts";

/** The host's clock at the Start: decades from the platform's, so the two never agree. */
const startedAt = Date.UTC(2040, 0, 1);

const runId = "run-side-clock";

/**
 * OpenAI's side connection, opened only when the test releases it. `listening` settles once
 * Runtime has attached its listeners, after which it takes in the call as connected in the same
 * turn; `emit` raises an event on Runtime's end, as the platform does.
 */
function sideConnection() {
  const listeners = new Map<string, ((event: ProviderSocketEvent) => void)[]>();
  let release = () => {};
  let listened = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const listening = new Promise<void>((resolve) => (listened = resolve));

  const socket: ProviderWebSocket = {
    readyState: 1,
    accept: () => undefined,
    close: () => undefined,
    send: () => undefined,
    addEventListener: (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);

      // The error listener is the last one Runtime attaches.
      if (type === "error") listened();
    },
  };

  return {
    connect: () => released.then(() => providerSuccess(socket)),
    release,
    listening,
    emit: (type: "message" | "error", event: ProviderSocketEvent) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
}

/** A browser's offer, reduced to its session description's version and one audio section. */
const audioOffer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

const startBody: HostedStartRequest = {
  runId,
  profile: "realtime-v1",
  selection: {
    conversation: { id: "provider-led", version: 1 },
    execution: { id: "realtime", version: 1 },
  },
  connection: { exchangeId: `exchange-${runId}`, input: { sdp: audioOffer } },
  // Instructions no model receives: this test never reaches a provider.
  execution: {
    agentInput: createProviderLedInput("<agent instructions>", "<finish>"),
  },
  startupExpiresAt: startedAt + 30_000,
  deliveryTarget: applicationDeliveryTarget(runId),
  executionSettings: realtimeRecommendedSettings,
  language: "en",
};

describe("Realtime's side connection, under the host's clock", () => {
  it.effect(
    "the call's connection, an OpenAI event and an error event on the side connection are recorded at the host's time",
    () =>
      Effect.gen(function* () {
        const side = sideConnection();

        const driver = realtimeTestDriver({
          createCall: async () =>
            providerSuccess({
              status: 201,
              answerSdp: "answer-sdp",
              responseContentType: "application/sdp",
              sessionLocation: "https://provider.test/rtc_side_clock",
              sessionId: "rtc_side_clock",
              upstreamRequestId: "req_call",
            }),
          connectSideband: side.connect,
        });

        // The application accepts the Run and stores whatever it is given.
        const delivery = Layer.succeed(HostDelivery, storingDelivery());

        const state = memoryHostState();

        const layer = hostLayer(
          state,
          { OPENAI_API_KEY: Redacted.make("test-key") },
          declareRuntime({ "provider-led": [hostedRealtimeOn({ driver })] }),
          { delivery, diagnosticLog: RunDiagnosticLog.readable },
        );

        yield* TestClock.setTime(startedAt);
        const host = yield* openHost(state, layer);

        const started = yield* host.methods.startRun(startBody);

        expect(started.runId).toBe(runId);

        yield* TestClock.setTime(startedAt + 1_000);
        side.release();
        yield* Effect.promise(() => side.listening);

        yield* TestClock.setTime(startedAt + 1_005);
        side.emit("message", {
          data: JSON.stringify({ type: "session.updated", event_id: "evt_1", session: {} }),
        });

        yield* TestClock.setTime(startedAt + 1_010);
        side.emit("error", {});

        const page = yield* host.methods.readDiagnostics(runId, null);

        const fromSide = page.records.flatMap(({ at, kind, payload }) =>
          kind === "realtime.provider_event_observed" ||
          kind === "runtime.live_degraded" ||
          (kind === "runtime.startup" && payload.includes('"sessionConnected"'))
            ? [{ kind, at }]
            : [],
        );

        expect(fromSide).toEqual([
          { kind: "runtime.startup", at: startedAt + 1_000 },
          { kind: "realtime.provider_event_observed", at: startedAt + 1_005 },
          { kind: "runtime.live_degraded", at: startedAt + 1_010 },
        ]);
      }),
  );
});

describe("Realtime's Start, with an offer Runtime does not read", () => {
  it.effect.each([
    // A session description one character past the 64 KiB Runtime reads.
    { offer: "longer than Runtime reads", sdp: audioOffer.padEnd(65_537, "a") },
    {
      offer: "with a data channel beside its audio",
      sdp: `${audioOffer}m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`,
    },
    {
      offer: "with video beside its audio",
      sdp: `${audioOffer}m=video 9 UDP/TLS/RTP/SAVPF 96\r\n`,
    },
  ])(
    "an offer $offer is refused as invalid_sdp_offer and never reaches OpenAI's call creation or side connection",
    ({ sdp }) =>
      Effect.gen(function* () {
        const reached: string[] = [];

        const driver = realtimeTestDriver({
          createCall: async () => {
            reached.push("createCall");

            return providerSuccess({
              status: 201,
              answerSdp: "answer-sdp",
              responseContentType: "application/sdp",
              sessionLocation: "https://provider.test/rtc_refused",
              sessionId: "rtc_refused",
              upstreamRequestId: "req_call",
            });
          },
          connectSideband: async () => {
            reached.push("connectSideband");

            return new Promise<never>(() => undefined);
          },
        });

        const state = memoryHostState();

        const layer = hostLayer(
          state,
          { OPENAI_API_KEY: Redacted.make("test-key") },
          declareRuntime({ "provider-led": [hostedRealtimeOn({ driver })] }),
          {
            delivery: Layer.succeed(HostDelivery, storingDelivery()),
            diagnosticLog: RunDiagnosticLog.readable,
          },
        );

        yield* TestClock.setTime(startedAt);
        const host = yield* openHost(state, layer);

        const refused = yield* Effect.flip(
          host.methods.startRun({
            ...startBody,
            connection: { ...startBody.connection, input: { sdp } },
          }),
        );

        expect({
          refused: { status: refused.status, error: refused.error, acceptance: refused.acceptance },
          reached,
          state: yield* host.methods.readState(runId),
        }).toEqual({
          refused: { status: 400, error: "invalid_sdp_offer", acceptance: "not_accepted" },
          reached: [],
          state: null,
        });
      }),
  );
});
