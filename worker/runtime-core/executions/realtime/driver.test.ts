import { expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import type { ProviderWebSocket } from "../../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import {
  realtimeTestDriver,
  type ProviderSocketEvent,
} from "../../../providers/openaiRealtime/testing/testDriver.ts";
import { providerSuccess } from "../../../runtime/providerOutcomes.ts";
import { openSide, type SideListener } from "./driver.ts";
import type { RealtimeRaw } from "./messages.ts";

/**
 * OpenAI's side connection, which opens at once; `receive` hands its message listeners a text
 * frame as OpenAI sends it.
 */
function sideConnection() {
  const listeners: ((event: ProviderSocketEvent) => void)[] = [];

  const socket: ProviderWebSocket = {
    readyState: 1,
    accept: () => undefined,
    close: () => undefined,
    send: () => undefined,
    addEventListener: (type, listener) => {
      if (type === "message") listeners.push(listener);
    },
  };

  return {
    connect: async () => providerSuccess(socket),
    receive: (text: string) => {
      for (const listener of listeners) listener({ data: text });
    },
  };
}

it.effect(
  "Realtime · the side driver delivers every server event it reads, in arrival order, even when observing one fails: the observation's defect neither drops the event nor stops the connection delivering",
  () =>
    Effect.gen(function* () {
      const side = sideConnection();
      const delivered: RealtimeRaw[] = [];
      const observed: string[] = [];

      const listener: SideListener = {
        opened: () => undefined,
        deliver: (raw) => delivered.push(raw),
        observe: (observation) => {
          observed.push(observation.type);

          // The host fails to observe the commit, as a defect in its diagnostics would.
          if (observation.type === "input_audio_buffer.committed")
            throw new Error("observation defect");
        },
        refused: () => undefined,
      };

      yield* openSide({
        apiKey: Redacted.make("<key>"),
        callId: "call-1",
        retryDeadlineAt: 30_000,
        models: { speechToSpeech: "<speech model>", speechToText: "<transcription model>" },
        listener,
        // The connection opens at once: no late upgrade is left to release.
        retain: () => undefined,
      }).pipe(Effect.provide(realtimeTestDriver({ connectSideband: side.connect })));

      side.receive('{"type":"input_audio_buffer.committed","event_id":"evt-1","item_id":"item-1"}');
      side.receive('{"type":"input_audio_buffer.cleared","event_id":"evt-2"}');

      // Each event is observed before it is delivered, the failed observation included.
      expect(observed).toEqual(["input_audio_buffer.committed", "input_audio_buffer.cleared"]);
      expect(delivered).toEqual([
        { type: "call.connected", callId: "call-1" },
        { type: "input_audio_buffer.committed", item_id: "item-1", event_id: "evt-1" },
        { type: "input_audio_buffer.cleared", event_id: "evt-2" },
      ]);
    }),
);
