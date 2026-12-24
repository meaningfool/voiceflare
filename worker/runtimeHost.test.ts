import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { declareRuntime } from "./runtime-core/host/declaration.ts";
import { hostedRealtimeOn } from "./runtime-core/host/executions/realtime.ts";
import { localHostLayers } from "./runtime-core/host/hostLayer.ts";
import { runtimeEntry, runtimeWorkerProps } from "./runtimeHost.ts";

/** A Runtime's entry with this purge TTL, over the local build's Layers, which purge nothing. */
const entryPurging = (purgeTtlMs: number | null) =>
  runtimeEntry({
    declaration: declareRuntime({ "provider-led": [hostedRealtimeOn()] }),
    props: Effect.succeed(
      runtimeWorkerProps({ name: "runtime-test", main: import.meta.url, env: {} }),
    ),
    layers: localHostLayers,
    purgeTtlMs,
  });

describe("runtimeEntry's purge TTL", () => {
  it.each([59_999, 31_536_000_001, 90_000.5, Number.NaN])(
    "refuses %d as the entry is made, before any Worker starts",
    (purgeTtlMs) => {
      expect(() => entryPurging(purgeTtlMs)).toThrow(RangeError);
    },
  );

  it.each([60_000, 31_536_000_000, null])("makes an entry with %s", (purgeTtlMs) => {
    expect(() => entryPurging(purgeTtlMs)).not.toThrow();
  });
});
