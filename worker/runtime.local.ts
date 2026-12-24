/**
 * The full Runtime's combinations: provider-led on Realtime, on Gemini Live and on Cascade, and
 * ordered steps on Cascade, with what a local build configures (`runtimeLocalConfiguration.ts`).
 * The local stack runs it through `worker/runtime.dev.ts`; the tests and the test compositions
 * host it from here, with no Alchemy module (`worker/runtime/testing/runtimeEntrypoint.ts`). The
 * standalone Runtime a deploy runs (`worker/runtime.ts`) imports nothing of this module.
 */
import { declareRuntime } from "./runtime-core/host/declaration.ts";
import { gateLayer } from "./runtime-core/host/gate.ts";
import { localHostLayers, type HostLayers } from "./runtime-core/host/hostLayer.ts";
import { hostedCascadeOn } from "./runtime-core/host/executions/cascade.ts";
import { hostedGeminiLiveOn } from "./runtime-core/host/executions/geminiLive.ts";
import { hostedRealtimeOn } from "./runtime-core/host/executions/realtime.ts";
import { localRuntimeConfiguration } from "./runtimeLocalConfiguration.ts";

const { realtimeStandIn, geminiLiveStandIn, cascadeStandIn, gateTestOptions } =
  localRuntimeConfiguration;

/**
 * Realtime on OpenAI, Gemini Live on Google and Cascade on Soniox and Cerebras, each or on the
 * stand-in at its edge a local build selects. A stand-in reads no key, but its execution still
 * starts only with its providers' keys held, as on the providers: the local stage binds
 * placeholders for them (`stack/environment.ts`).
 */
const cascade = hostedCascadeOn(cascadeStandIn === undefined ? {} : { connection: cascadeStandIn });

const executions = [
  hostedRealtimeOn(realtimeStandIn === undefined ? {} : { driver: realtimeStandIn }),
  hostedGeminiLiveOn(geminiLiveStandIn === undefined ? {} : { connection: geminiLiveStandIn }),
  cascade,
];

/**
 * The full Runtime's declaration: provider-led on every execution, and ordered steps on Cascade,
 * which tests also host with some of the host's Layers replaced.
 */
export const fullRuntime = declareRuntime({
  "provider-led": executions,
  "ordered-steps": [cascade],
});

/**
 * What a local build configures of the host: the Run's log in its own storage, which the local
 * `/diagnostics` route reads, no purge of a settled Run's storage, and the voice Gate's test
 * options, when selected.
 */
export const localLayers: HostLayers = {
  ...localHostLayers,
  ...(gateTestOptions === undefined ? {} : { gate: gateLayer(gateTestOptions) }),
};
