import * as HttpRouter from "effect/http/HttpRouter";
import { afterEach, describe, expect, it } from "vitest";
import { labRouterConfig, labRoutes } from "./labApi.ts";
import { testLabDatabase } from "./testing/labDatabase.ts";
import type { LabEnvironmentCapabilities } from "./types.ts";

const handlers: Array<{ dispose: () => Promise<void> }> = [];

afterEach(async () => {
  for (const handler of handlers.splice(0)) await handler.dispose();
});

function serve(env: LabEnvironmentCapabilities) {
  const handler = HttpRouter.toWebHandler(labRoutes(env), {
    routerConfig: labRouterConfig,
    disableLogger: true,
  });

  handlers.push(handler);

  return (path: string, init?: RequestInit) =>
    handler.handler(new Request(`https://lab.test${path}`, init));
}

describe("Lab's HTTP API", () => {
  it("answers each path as before", async () => {
    const database = testLabDatabase();
    const lab = serve({ LAB_DB: database.sql });

    const health = await lab("/health");
    const prompts = await lab("/_api/prompts");
    const missing = await lab("/_api/unknown");
    const preflight = await lab("/_api/runtime/runs", { method: "OPTIONS" });
    const noRuntime = await lab("/_api/runtime/health");

    expect([health.status, await health.json()]).toEqual([
      200,
      { ok: true, service: "lab", hasRuntimeWorkerBinding: false, hasLabDatabaseBinding: true },
    ]);
    expect(prompts.status).toBe(200);
    expect(Array.isArray(await prompts.json())).toBe(true);
    expect([missing.status, await missing.json()]).toEqual([404, { error: "not_found" }]);
    expect(preflight.status).toBe(204);
    expect(noRuntime.status).toBe(503);
    database.close();
  });
});
