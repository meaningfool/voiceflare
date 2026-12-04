/**
 * The full Runtime's combinations: Original, Goodbye and Questions on Realtime, with what a local
 * build configures (`runtimeLocalConfiguration.ts`). The stack runs them through
 * `worker/runtime.ts`; the tests and the test compositions host them from here, with no Alchemy
 * module (`worker/runtime/testing/localRuntimeEntrypoint.ts`).
 */
import { declareRuntime } from "./interview/host/declaration.ts";
import { gateLayer } from "./interview/host/gate.ts";
import { localHostLayers, type HostLayers } from "./interview/host/hostLayer.ts";
import { hostedRealtimeOn } from "./interview/host/realtimeHost.ts";
import { localRuntimeConfiguration } from "./runtimeLocalConfiguration.ts";

const { realtimeStandIn, gateTestOptions } = localRuntimeConfiguration;

/** Realtime on OpenAI, or on the stand-in at its edge a local build selects, which needs no key. */
const executions = [hostedRealtimeOn({ standIn: realtimeStandIn !== undefined })];

/** The full Runtime's declaration, which tests also host with some of the host's Layers replaced. */
export const fullRuntime = declareRuntime({
  "original-interview": executions,
  "goodbye-interview": executions,
  "questions-interview": executions,
});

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
