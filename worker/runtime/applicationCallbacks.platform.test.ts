// Runtime's bounded calls to an application's RPC methods on workerd (#1333, #1377): the actual
// bounded callers (Runtime's admission and its delivery attempt) reach a stalling application over
// a service binding, through the callbacks Runtime makes from the application's typed RPC stub
// (worker/runtimeApplicationDelivery.ts). No signal crosses an RPC call, so each bound is the
// caller's own: the caller stops waiting at its bound, after the application's call began, and
// makes no call once its bound has passed.
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Schema } from "effect";
import { startPlatform, type Platform } from "../shared/testing/localPlatform.ts";
import { platformBuildOptions } from "../shared/testing/platformBuild.ts";

let platform: Platform;

// Runtime's side: each request names one bounded call to make to the stalling application.
const callerEntry = `
import { Effect } from "effect";
import { deliverSnapshot } from "./worker/runtime-core/host/delivery.ts";
import { labStub } from "./worker/runtime/testing/applicationCallbacks.ts";
import { labCallbacks } from "./worker/runtimeLabDelivery.ts";
import { createRuntimeHostDelivery } from "./worker/runtimeHostDelivery.ts";
import { createRuntimeTranscriptSnapshot } from "./worker/shared/runtimeTranscriptSnapshot.ts";
const target = { integration: "lab", context: { runId: "run_stalled" } };
// The deadline given to the admission and to the delivery attempt: long enough for Runtime to
// reach the application on a busy machine, where its first call can run more than 20 ms before it
// checks the deadline, and well short of the application's one-second stall. The caller then
// stops at its bound after the application's call began (#1371).
const deadlineMs = 250;
export default { async fetch(request, env) {
  const delivery = createRuntimeHostDelivery({
    LAB_CALLBACK_WORKER: labCallbacks(labStub(env.APPLICATION)),
  });
  const call = new URL(request.url).pathname.slice(1);
  const before = await env.APPLICATION.calls();
  const started = Date.now();
  let answer;
  if (call === "admission")
    answer = await Effect.runPromise(
      delivery.authorize(target, "run_stalled", Date.now() + deadlineMs).pipe(
        Effect.as("admitted"),
        Effect.catch((caught) => Effect.succeed(caught.message)),
      ),
    );
  if (call === "publication" || call === "passed") {
    const snapshot = await createRuntimeTranscriptSnapshot(1, { turns: [] });
    const deadlineAt = call === "passed" ? Date.now() - 1 : Date.now() + deadlineMs;
    answer = await Effect.runPromise(deliverSnapshot(delivery, "run_stalled", target, snapshot, deadlineAt));
  }
  const elapsed = Date.now() - started;
  // The caller's context stays open while the application works on.
  await new Promise((resolve) => setTimeout(resolve, 250));
  return Response.json({ answer, elapsed, calls: (await env.APPLICATION.calls()) - before });
} };`;

// The application's side: every delivery method stalls for a second, past each caller's bound.
const applicationEntry = `
import { WorkerEntrypoint } from "cloudflare:workers";
let calls = 0;
const stall = async () => { calls++; await new Promise((resolve) => setTimeout(resolve, 1000)); return { ok: true }; };
export default class StalledApplication extends WorkerEntrypoint {
  calls() { return calls; }
  confirmRun() { return stall(); }
  reportReadiness() { return stall(); }
  recordTranscript() { return stall(); }
  completeRun() { return stall(); }
}`;

async function bundle(contents: string) {
  const result = await build({
    ...platformBuildOptions,
    stdin: { contents, resolveDir: process.cwd() },
  });

  return result.outputFiles[0]?.text ?? "";
}

beforeAll(async () => {
  const [caller, application] = await Promise.all([bundle(callerEntry), bundle(applicationEntry)]);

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
