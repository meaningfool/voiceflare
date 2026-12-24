/**
 * Test support: a process that hosts a Run as a deployed Runtime does, none of the host's Layers
 * replaced, so that `diagnosticLog.test.ts` reads what production writes to its console: one object
 * refuses a Start whose provider key it lacks, and another wakes with a stored Run that nothing
 * names any more. Its storage is in memory (`memoryState.testing.ts`).
 *
 * Piece: host (test support)
 * Implements: none
 */
import { Effect } from "effect";
import { realtimeRecommendedSettings } from "../../providers/openaiRealtime/settings.ts";
import { createProviderLedInput } from "../../runtime/testing/providerLedSamples.ts";
import { declareRuntime } from "./declaration.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { hostLayer, openHost } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import type { HostState } from "./services.ts";

const deployed = (state: HostState) =>
  openHost(state, hostLayer(state, {}, declareRuntime({ "provider-led": [hostedRealtimeOn()] })));

const refused = Effect.gen(function* () {
  const host = yield* deployed(memoryHostState());

  yield* Effect.flip(
    host.methods.startRun({
      runId: "run-refused",
      profile: "realtime-v1",
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "realtime", version: 1 },
      },
      connection: {
        exchangeId: "exchange-refused",
        input: { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
      },
      execution: { agentInput: createProviderLedInput("<agent instructions>", "<finish>") },
      startupExpiresAt: Date.UTC(2100, 0, 1),
      executionSettings: realtimeRecommendedSettings,
      language: "en",
    }),
  );
});

/** Neither its envelope, which is missing, nor its Start says whose Run it is. */
const unnamed = Effect.gen(function* () {
  const state = memoryHostState();
  state.storage.sql.exec("CREATE TABLE run_start (id INTEGER PRIMARY KEY, row TEXT NOT NULL)");
  state.storage.sql.exec("INSERT INTO run_start (row) VALUES ('{')");
  yield* deployed(state);
});

await Effect.runPromise(Effect.andThen(refused, unnamed));
