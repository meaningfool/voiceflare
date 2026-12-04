/**
 * The full Runtime's combination: provider-led on Realtime, with what a local build configures
 * (`runtimeLocalConfiguration.ts`). The stack runs it through `worker/runtime.ts`; the tests and
 * the test compositions host it from here, with no Alchemy module
 * (`worker/runtime/testing/localRuntimeEntrypoint.ts`).
 */
import { declareRuntime } from "./runtime-core/host/declaration.ts";
import { gateLayer } from "./runtime-core/host/gate.ts";
import { localHostLayers, type HostLayers } from "./runtime-core/host/hostLayer.ts";
import { hostedRealtimeOn } from "./runtime-core/host/realtimeHost.ts";
import { localRuntimeConfiguration } from "./runtimeLocalConfiguration.ts";

const { realtimeStandIn, gateTestOptions } = localRuntimeConfiguration;

/** Realtime on OpenAI, or on the stand-in at its edge a local build selects, which needs no key. */
const executions = [hostedRealtimeOn({ standIn: realtimeStandIn !== undefined })];

/** The full Runtime's declaration, which tests also host with some of the host's Layers replaced. */
export const fullRuntime = declareRuntime({ "provider-led": executions });

/**
 * What a local build configures of the host: the reader of the Run's log, which the local
 * `/diagnostics` route reads, the Realtime stand-in as the host's driver, and the voice Gate's
 * test options, each when selected.
 */
export const localLayers: HostLayers = {
  ...localHostLayers,
  ...(realtimeStandIn === undefined ? {} : { driver: realtimeStandIn }),
  ...(gateTestOptions === undefined ? {} : { gate: gateLayer(gateTestOptions) }),
};
