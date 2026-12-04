/**
 * The full Runtime's combinations: Original, Goodbye and Questions on Realtime and on Cascade,
 * with what a local build configures (`runtimeLocalConfiguration.ts`). The stack runs them
 * through `worker/runtime.ts`; the tests and the test compositions host them from here, with no
 * Alchemy module (`worker/runtime/testing/localRuntimeEntrypoint.ts`).
 */
import { hostedCascade, HostCascadeProviders } from "./interview/host/cascadeHost.ts";
import { declareRuntime } from "./interview/host/declaration.ts";
import { gateLayer } from "./interview/host/gate.ts";
import { localHostLayers, type HostLayers } from "./interview/host/hostLayer.ts";
import { hostedRealtime } from "./interview/host/realtimeHost.ts";
import { localRuntimeConfiguration } from "./runtimeLocalConfiguration.ts";

const { cascadeProviders, gateTestOptions } = localRuntimeConfiguration;

/** Cascade on its real providers, or on the stand-ins a local build selects, which need none. */
const cascade = hostedCascade(
  cascadeProviders === undefined
    ? {}
    : { providers: HostCascadeProviders.standIns(cascadeProviders), standIns: true },
);

const executions = [hostedRealtime, cascade];

/** The full Runtime's declaration, which tests also host with some of the host's Layers replaced. */
export const fullRuntime = declareRuntime({
  "original-interview": executions,
  "goodbye-interview": executions,
  "questions-interview": executions,
});

/**
 * What a local build configures of the host: the reader of the Run's log, which the local
 * `/diagnostics` route reads, and the voice Gate's test options, if selected.
 */
export const localLayers: HostLayers =
  gateTestOptions === undefined
    ? localHostLayers
    : { ...localHostLayers, gate: gateLayer(gateTestOptions) };
