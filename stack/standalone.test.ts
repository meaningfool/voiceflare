// The stack's two branches as Alchemy plans them, offline (stack/description.ts): a deploy's stage,
// outside `alchemy dev`, declares the standalone Runtime alone (worker/runtime.ts), and a local
// stage still declares Runtime's local entry with Lab (worker/runtime.dev.ts), which serves its page's
// built files unless the stage starts it without them, as the harness's stages do. Each plan runs with
// no Cloudflare credential, no provider key and no stage variable but those it names, and reaches
// no account; nothing is deployed.
import { beforeAll, expect, it } from "vitest";
import { describedWorker, describeStack, type StackDescription } from "./description.ts";
import { stageVariables } from "./stageVariables.ts";

/** A provider key's placeholder, which a plan binds as secret text and never prints. */
const placeholderKey = "standalone-test-placeholder";

let standalone: StackDescription;
let inEurope: StackDescription;
/** The standard error of a description refused, or none for one that was not. */
let elsewhere: string | undefined;
let local: StackDescription;
let withoutPage: StackDescription;

beforeAll(async () => {
  [standalone, inEurope, elsewhere, local, withoutPage] = await Promise.all([
    describeStack("standalone", undefined, { kind: "deploy" }),
    describeStack("standalone-eu", undefined, {
      kind: "deploy",
      variables: { [stageVariables.runtimeJurisdiction]: "eu", GEMINI_API_KEY: placeholderKey },
    }),
    describeStack("standalone-elsewhere", undefined, {
      kind: "deploy",
      variables: { [stageVariables.runtimeJurisdiction]: "mars" },
    }).then(
      () => undefined,
      (failure: Readonly<{ stderr: string }>) => failure.stderr,
    ),
    describeStack("standalone-local", { realtimeStandIn: true, geminiLiveStandIn: true }),
    describeStack("standalone-local-without-page", { realtimeStandIn: true, labWithoutPage: true }),
  ]);
});

it("plans a deploy's stage as the standalone Runtime alone: no Lab, no Lab database or assets, and no stand-in", () => {
  expect(standalone.resources).toEqual({ Runtime: "Cloudflare.Worker" });

  const runtime = describedWorker(standalone, "Runtime");

  expect(runtime.main).toBe("worker/runtime.ts");
  expect(runtime.defines).toEqual({});
  expect(runtime.workersDev).toBe(false);
  expect(runtime.assets).toBeUndefined();
  // Its Run controllers and its version: no application, no database, no assets and no key the
  // deploy's environment leaves unset.
  expect(runtime.bindings).toEqual({
    RUN_CONTROLLER: { type: "durable_object_namespace", className: "RunController" },
    VERSION_METADATA: { type: "version_metadata" },
  });
});

it("binds the standalone Runtime the jurisdiction and the provider keys its deploy's environment sets, each as secret text", () => {
  expect(inEurope.resources).toEqual({ Runtime: "Cloudflare.Worker" });

  expect(describedWorker(inEurope, "Runtime").bindings).toEqual({
    GEMINI_API_KEY: { type: "secret_text" },
    RUN_CONTROLLER: { type: "durable_object_namespace", className: "RunController" },
    VERSION_METADATA: { type: "version_metadata" },
    VOICEFLARE_RUNTIME_JURISDICTION: { type: "secret_text" },
  });
});

it("refuses to plan a deploy's stage whose environment names no jurisdiction Durable Objects have", () => {
  expect(elsewhere).toContain("VOICEFLARE_RUNTIME_JURISDICTION");
});

it("still plans a local stage as Runtime's local entry with Lab, its database and its assets, and the stand-ins the stage selects", () => {
  expect(local.resources).toMatchObject({
    Runtime: "Cloudflare.Worker",
    Lab: "Cloudflare.Worker",
    LabDb: "Cloudflare.D1Database",
  });

  const runtime = describedWorker(local, "Runtime");
  const lab = describedWorker(local, "Lab");

  expect(runtime.main).toBe("worker/runtime.dev.ts");
  expect(runtime.defines).toEqual({
    LOCAL_REALTIME_STAND_IN: "true",
    LOCAL_GEMINI_LIVE_STAND_IN: "true",
  });
  expect(runtime.bindings.Lab).toEqual({ type: "service" });
  expect(lab.bindings.RUNTIME_WORKER).toEqual({ type: "service", worker: runtime.name });
  expect(lab.assets?.directory).toBe("dist/lab/client");
});

it("plans Lab without its page's built files on a stage that starts it without them, as the harness's stages do, its binding to Runtime kept", () => {
  const runtime = describedWorker(withoutPage, "Runtime");
  const lab = describedWorker(withoutPage, "Lab");

  expect(lab.assets).toBeUndefined();
  expect(lab.bindings.RUNTIME_WORKER).toEqual({ type: "service", worker: runtime.name });
  expect(runtime.bindings.Lab).toEqual({ type: "service" });
});
