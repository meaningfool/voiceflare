/**
 * The full Runtime's combinations: provider-led on Realtime, on Gemini Live and on Cascade, with
 * what a local build configures
 * (`runtimeLocalConfiguration.ts`). The stack runs it through `worker/runtime.ts`; the tests and
 * the test compositions host it from here, with no Alchemy module
 * (`worker/runtime/testing/runtimeEntrypoint.ts`).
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
 * stand-in at its edge a local build selects, which needs no key.
 */
const executions = [
  realtimeStandIn === undefined
    ? hostedRealtimeOn({ standIn: false })
    : hostedRealtimeOn({ standIn: true, driver: realtimeStandIn }),
  geminiLiveStandIn === undefined
    ? hostedGeminiLiveOn({ standIn: false })
    : hostedGeminiLiveOn({ standIn: true, connection: geminiLiveStandIn }),
  cascadeStandIn === undefined
    ? hostedCascadeOn({ standIn: false })
    : hostedCascadeOn({ standIn: true, connection: cascadeStandIn }),
];

/** The full Runtime's declaration, which tests also host with some of the host's Layers replaced. */
export const fullRuntime = declareRuntime({ "provider-led": executions });

/**
 * What a local build configures of the host: the reader of the Run's log, which the local
 * `/diagnostics` route reads, and the voice Gate's test options, when selected.
 */
export const localLayers: HostLayers = {
  ...localHostLayers,
  ...(gateTestOptions === undefined ? {} : { gate: gateLayer(gateTestOptions) }),
};
