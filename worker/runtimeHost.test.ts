import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { declareRuntime } from "./runtime-core/host/declaration.ts";
import { hostedRealtimeOn } from "./runtime-core/host/executions/realtime.ts";
import {
  entryLayers,
  hostLayer,
  localHostLayers,
  openHost,
  type HostLayers,
} from "./runtime-core/host/hostLayer.ts";
import { memoryHostState } from "./runtime-core/host/memoryState.testing.ts";
import { HostRetention } from "./runtime-core/host/services.ts";
import { capturedWorkersLogs } from "./runtime-core/host/telemetrySink.testing.ts";
import { runtimeEntry, runtimeWorkerProps } from "./runtimeHost.ts";

const declaration = declareRuntime({ "provider-led": [hostedRealtimeOn()] });

/** A Runtime's entry with this purge TTL, over the local build's Layers, which purge nothing. */
const entryPurging = (purgeTtlMs: number | null) =>
  runtimeEntry({
    declaration,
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

const startedAt = Date.UTC(2040, 0, 1);

const minute = 60_000;

/** Production's log, which keeps nothing in the object: what it holds is the fence's alone. */
const quietLog: HostLayers = { diagnosticLog: capturedWorkersLogs().layer };

describe("runtimeEntry's purge TTL in a running host, in place of its layers' retention", () => {
  it.effect.each([
    {
      name: "null keeps everything over a TTL of its layers'",
      layers: { ...quietLog, retention: HostRetention.withTtl(minute) },
      purgeTtlMs: null,
      purgedAfter: null,
    },
    {
      name: "a TTL purges over a local build's layers, which purge nothing",
      layers: localHostLayers,
      purgeTtlMs: 2 * minute,
      purgedAfter: 2 * minute,
    },
    {
      name: "a TTL replaces another of its layers'",
      layers: { ...quietLog, retention: HostRetention.withTtl(minute) },
      purgeTtlMs: 3 * minute,
      purgedAfter: 3 * minute,
    },
    {
      name: "unset leaves its layers' own",
      layers: { ...quietLog, retention: HostRetention.withTtl(minute) },
      purgeTtlMs: undefined,
      purgedAfter: minute,
    },
  ])("$name", ({ layers, purgeTtlMs, purgedAfter }) =>
    Effect.gen(function* () {
      const state = memoryHostState();
      yield* TestClock.setTime(startedAt);
      // The Layers the entry hosts, as it makes them from its options.
      const host = yield* openHost(
        state,
        hostLayer(state, {}, declaration, entryLayers(layers, purgeTtlMs)),
      );
      const tables = () =>
        state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'run_%'")
          .toArray()
          .map(({ name }) => name);

      // A fence is all the object holds: it is kept for the TTL the host runs with, or for good.
      expect(yield* host.methods.resolveStartAcceptance("run-fenced")).toBe("not_accepted");
      const scheduled = state.alarm.at();
      yield* TestClock.setTime(startedAt + 365 * 24 * 60 * minute);
      yield* state.alarm.fire(host.wake);

      expect({ scheduled, tables: tables() }).toEqual(
        purgedAfter === null
          ? { scheduled: null, tables: ["run_fence"] }
          : { scheduled: startedAt + purgedAfter, tables: [] },
      );
    }),
  );
});
