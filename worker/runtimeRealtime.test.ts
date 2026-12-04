import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { fullRuntime } from "./runtime.local.ts";
import { localRuntimeReads, runtimeOperations } from "./runtimeWorker.ts";

const runtimeUrl = "https://runtime.example.test";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A local Runtime's HTTP, whose Run controllers no request here may reach. */
const localReads = localRuntimeReads(
  () => {
    throw new Error("no Run controller is reached");
  },
  () => Effect.die(new Error("no Run controller is reached")),
);

describe("Runtime Worker", () => {
  it.effect("reports Runtime health without Lab D1", () =>
    Effect.gen(function* () {
      const operations = runtimeOperations(
        fullRuntime,
        Effect.succeed({ OPENAI_API_KEY: "sk-test-secret" }),
      );

      expect(yield* operations.checkHealth()).toEqual({ ok: true, service: "runtime" });
    }),
  );

  it.effect.each([
    ["POST", "/_runtime/realtime-calls"],
    ["POST", "/_runtime/realtime-calls/rtc_123/hangup"],
    ["GET", "/_runtime/sideband-events?runId=run_123&callId=rtc_123&durationMs=1200"],
  ] as const)("serves no %s %s, without native I/O", ([method, path]) =>
    Effect.gen(function* () {
      const nativeFetch = vi.fn();
      vi.stubGlobal("fetch", nativeFetch);

      const response = yield* localReads(
        new Request(`${runtimeUrl}${path}`, method === "POST" ? { method, body: "v=0" } : {}),
      );

      expect(response.status).toBe(404);
      expect(yield* Effect.promise(() => response.json())).toEqual({ error: "not_found" });
      expect(nativeFetch).not.toHaveBeenCalled();
    }),
  );
});
