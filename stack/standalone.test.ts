// The stack's two branches as Alchemy plans them, offline (stack/description.ts): a deploy's stage,
// outside `alchemy dev`, declares the standalone Runtime alone (worker/runtime.ts), and a local
// stage still declares Runtime's local entry with Lab (worker/runtime.dev.ts), which serves its page's
// built files unless the stage starts it without them, as the harness's stages do. Each plan runs with
// no Cloudflare credential, no provider key and no stage variable but those it names, and reaches
// no account; nothing is deployed. The five stages are planned in one process, one after another,
// which imports the stack's module graph once (`describeStacks`).
import { beforeAll, expect, it } from "vitest";
import {
  describedWorker,
  describeStacks,
  type PlannedStage,
  type StackDescription,
} from "./description.ts";
import { stageVariables } from "./stageVariables.ts";

/** A provider key's placeholder, which a plan binds as secret text and never prints. */
const placeholderKey = "standalone-test-placeholder";

let standalone: StackDescription;
let inEurope: StackDescription;
/** Why Alchemy refused to plan a stage, or none for one it planned. */
let elsewhere: string | undefined;
let local: StackDescription;
let withoutPage: StackDescription;

/** The description of a stage Alchemy planned. */
function described(planned: PlannedStage | undefined): StackDescription {
  if (planned === undefined || "refused" in planned)
    throw new Error(`The stage was not planned: ${planned?.refused ?? "no plan"}`);

  return planned.described;
}

beforeAll(async () => {
  // The plain deploy's stage comes after the one in Europe, so that a variable left from one
  // stage's environment to the next would show in its bindings.
  const planned = await describeStacks([
    {
      stage: "standalone-eu",
      mode: {
        kind: "deploy",
        variables: { [stageVariables.runtimeJurisdiction]: "eu", GEMINI_API_KEY: placeholderKey },
      },
    },
    { stage: "standalone", mode: { kind: "deploy" } },
    {
      stage: "standalone-elsewhere",
      mode: { kind: "deploy", variables: { [stageVariables.runtimeJurisdiction]: "mars" } },
    },
    { stage: "standalone-local", options: { realtimeStandIn: true, geminiLiveStandIn: true } },
    {
      stage: "standalone-local-without-page",
      options: { realtimeStandIn: true, labWithoutPage: true },
    },
  ]);
  const refusal = planned[2];

  inEurope = described(planned[0]);
  standalone = described(planned[1]);
  elsewhere = refusal !== undefined && "refused" in refusal ? refusal.refused : undefined;
  local = described(planned[3]);
  withoutPage = described(planned[4]);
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
