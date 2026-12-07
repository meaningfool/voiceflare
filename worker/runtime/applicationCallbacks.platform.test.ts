// Runtime's bounded calls to an application's RPC methods on workerd (#1333, #1377): the actual
// bounded callers (Runtime's admission and its delivery attempt) reach a stalling application over
// a service binding, through the callbacks Runtime makes from the application's typed RPC stub
// (worker/runtimeApplicationDelivery.ts). No signal crosses an RPC call, so each bound is the
// caller's own: the caller stops waiting at its bound, after the application's call began, and
// makes no call once its bound has passed.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Schema } from "effect";
import { startPlatform, type Platform } from "../shared/testing/localPlatform.ts";
import { platformBuildOptions } from "../shared/testing/platformBuild.ts";

let platform: Platform;

/** The stalled calls, each waiting at the gate until the caller releases them. */
const stalled = new Set<() => void>();

/**
 * The gate the application's stalled calls wait on: a call waits until the caller, once it
 * stopped waiting, releases every call waiting.
 */
async function gate(request: Request): Promise<Response> {
  if (new URL(request.url).pathname === "/release") {
    for (const release of stalled) release();
    stalled.clear();
  } else await new Promise<void>((release) => stalled.add(release));

  return new Response(null, { status: 204 });
}

/** One Worker of the composition, bundled from its typed entry module. */
async function bundle(entry: URL) {
  const result = await build({ ...platformBuildOptions, entryPoints: [fileURLToPath(entry.href)] });

  return result.outputFiles[0]?.text ?? "";
}

beforeAll(async () => {
  // Runtime's side, which makes each bounded call, and the application's, which stalls every one.
  const [caller, application] = await Promise.all([
    bundle(new URL("./boundedCaller.worker.testing.ts", import.meta.url)),
    bundle(new URL("./stalledApplication.worker.testing.ts", import.meta.url)),
  ]);

  platform = await startPlatform({
    workers: [
      {
        name: "runtime",
        modules: [{ name: "runtime.js", type: "ESModule", content: caller }],
        compatibilityDate: "2026-06-05",
        compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
        serviceBindings: { APPLICATION: "application" },
      },
      {
        name: "application",
        modules: [{ name: "application.js", type: "ESModule", content: application }],
        compatibilityDate: "2026-06-05",
        serviceBindings: { GATE: gate },
      },
    ],
  });
}, 120_000);

afterAll(async () => {
  await platform?.dispose();
});

const decodeAnswer = Schema.decodeUnknownSync(
  Schema.Struct({ answer: Schema.Unknown, elapsed: Schema.Number, calls: Schema.Number }),
);

/** One bounded call, the time the caller waited, and the application's calls so far. */
async function bounded(call: string) {
  return decodeAnswer(await (await platform.dispatchFetch(`https://runtime.test/${call}`)).json());
}

describe("Runtime's bounded calls to an application's RPC methods on workerd", () => {
  it("makes no call once its deadline has passed", async () => {
    const { answer, elapsed, calls } = await bounded("passed");

    expect(answer).toEqual({ delivered: false, error: "callback_timed_out", permanent: false });
    expect(elapsed).toBeLessThan(250);
    expect(calls).toBe(0);
  });

  it("answers an admission the application does not answer within its bound as unavailable", async () => {
    const { answer, elapsed, calls } = await bounded("admission");

    expect(answer).toBe("runtime_delivery_unavailable");
    expect(elapsed).toBeLessThan(750);
    expect(calls).toBeGreaterThan(0);
  });

  it("ends a delivery attempt the application does not answer at its bound, for a retry", async () => {
    const { answer, elapsed, calls } = await bounded("publication");

    expect(answer).toEqual({ delivered: false, error: "callback_timed_out", permanent: false });
    expect(elapsed).toBeLessThan(750);
    expect(calls).toBe(1);
  });
});
