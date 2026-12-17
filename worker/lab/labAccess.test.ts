// Lab answers only its own page (labAccess.ts): its checks of a request's Host and Origin, before
// its router, the CORS headers it sends, the JSON its writes need, and the media upgrade it
// forwards, at Lab's real routes.
import { describe, expect, it } from "vitest";
import { fakeRuntime } from "../runtime/testing/fakeRuntime.ts";
import { createTestLabD1Database } from "../shared/testing/d1.ts";
import { createLabRun } from "./persistence/labD1.ts";
import { runLab } from "./testing/labDatabase.ts";
import { labWorkerTestHarness as labWorker, type TestLabEnvironment } from "./testing/labWorker.ts";

const lab = "http://localhost:8795";
const foreignOrigin = "https://page.example";

/** A page asset, served as Lab's page's built files are. */
const assets = { fetch: () => new Response("<!doctype html>", { status: 200 }) };

/** Lab's answer to `init` at `url`, with a test database, and the database's prompt count. */
async function answer(url: string, init: RequestInit = {}, env: TestLabEnvironment = {}) {
  const database = createTestLabD1Database();

  try {
    const response = await labWorker.fetch(new Request(url, init), {
      LAB_DB: database.d1,
      ASSETS: assets,
      ...env,
    });

    return {
      status: response.status,
      allowOrigin: response.headers.get("Access-Control-Allow-Origin"),
      body: await response.text(),
    };
  } finally {
    database.close();
  }
}

/** A new prompt, sent by a page of `origin`. */
const createPrompt = (origin: string) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: origin },
  body: JSON.stringify({ name: "Experiment", content: "text" }),
});

describe("Lab answers only its own page", () => {
  it.each([
    ["GET", `${lab}/_api/prompts`, { headers: { Origin: foreignOrigin } }],
    ["POST", `${lab}/_api/prompts`, createPrompt(foreignOrigin)],
    [
      "OPTIONS",
      `${lab}/_api/runtime/runs`,
      { method: "OPTIONS", headers: { Origin: foreignOrigin } },
    ],
    ["POST from another local port", `${lab}/_api/prompts`, createPrompt("http://localhost:3000")],
  ] as const)(
    "refuses %s from a foreign Origin with 403, and no CORS header",
    async (_, url, init) => {
      await expect(answer(url, init)).resolves.toEqual({
        status: 403,
        allowOrigin: null,
        body: JSON.stringify({ error: "lab_origin_forbidden" }),
      });
    },
  );

  it.each([
    ["a name that is not loopback", "http://lab.example:8795/_api/prompts", {}],
    ["a rebound name on Lab's port", "http://evil.example:8795/", {}],
    [
      "loopback on another port than Lab's",
      "http://localhost:9999/_api/prompts",
      { LAB_PORT: 8795 },
    ],
  ] as const)("refuses a Host with %s with 403", async (_, url, env) => {
    await expect(answer(url, {}, env)).resolves.toEqual({
      status: 403,
      allowOrigin: null,
      body: JSON.stringify({ error: "lab_host_forbidden" }),
    });
  });

  it("serves its own page and its API to its own origin, on every loopback name, on its port", async () => {
    for (const origin of ["http://localhost:8795", "http://127.0.0.1:8795", "http://[::1]:8795"]) {
      const page = await answer(
        `${origin}/`,
        { headers: { Accept: "text/html" } },
        { LAB_PORT: 8795 },
      );
      const listed = await answer(`${origin}/_api/prompts`, {}, { LAB_PORT: 8795 });
      const created = await answer(`${origin}/_api/prompts`, createPrompt(origin), {
        LAB_PORT: 8795,
      });

      expect([page.status, listed.status, created.status]).toEqual([200, 200, 201]);
    }
  });

  it("allows one extra local origin only when configured, and never a configured origin that is not local", async () => {
    const extra = "http://localhost:5173";
    const preflight = { method: "OPTIONS", headers: { Origin: extra } };

    await expect(answer(`${lab}/_api/runtime/runs`, preflight)).resolves.toMatchObject({
      status: 403,
    });
    await expect(
      answer(`${lab}/_api/runtime/runs`, preflight, { ALLOWED_ORIGIN: extra }),
    ).resolves.toMatchObject({ status: 204, allowOrigin: extra });
    await expect(
      answer(`${lab}/_api/prompts`, createPrompt(extra), { ALLOWED_ORIGIN: extra }),
    ).resolves.toMatchObject({ status: 201, allowOrigin: extra });
    await expect(
      answer(`${lab}/_api/prompts`, createPrompt(foreignOrigin), {
        ALLOWED_ORIGIN: foreignOrigin,
      }),
    ).resolves.toMatchObject({ status: 403, allowOrigin: null });
  });

  it("sends no wildcard Access-Control-Allow-Origin in any answer", async () => {
    const answers = [
      await answer(`${lab}/health`),
      await answer(`${lab}/_api/prompts`),
      await answer(`${lab}/_api/runtime/runs`, { method: "OPTIONS" }),
      await answer(`${lab}/_api/unknown`),
      await answer(`${lab}/_api/runs/lab_unknown`),
      await answer(`${lab}/_api/prompts`, createPrompt(lab)),
      await answer(`${lab}/_api/prompts`, { headers: { Origin: foreignOrigin } }),
    ];

    expect(answers.map(({ allowOrigin }) => allowOrigin)).toEqual(answers.map(() => null));
  });

  it.each([
    "text/plain",
    "text/plain;charset=application/json",
    "application/x-www-form-urlencoded",
  ])("refuses a write whose body is %s, though its text is JSON", async (contentType) => {
    const created = await answer(`${lab}/_api/prompts`, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: JSON.stringify({ name: "Experiment", content: "text" }),
    });

    expect({ status: created.status, body: created.body }).toEqual({
      status: 400,
      body: JSON.stringify({ error: "invalid_lab_prompt_request" }, null, 2),
    });
  });
});

describe("Lab's forward of its page's media upgrade", () => {
  it("refuses a foreign Origin with 403 before Runtime, and forwards its own page's upgrade with its subprotocols and without its Origin", async () => {
    const database = createTestLabD1Database();
    const forwarded: Readonly<{ origin: string | null; protocols: string | null }>[] = [];

    const runtime = fakeRuntime(
      {},
      {
        fetch: async (request: Request) => {
          forwarded.push({
            origin: request.headers.get("Origin"),
            protocols: request.headers.get("Sec-WebSocket-Protocol"),
          });

          return new Response("attached", { status: 202 });
        },
      },
    );

    try {
      const { runId } = await runLab(database.d1, createLabRun());

      const attach = (origin: string) =>
        labWorker.fetch(
          new Request(`${lab}/_api/runtime/runs/${runId}/media`, {
            headers: {
              Upgrade: "websocket",
              Origin: origin,
              "Sec-WebSocket-Protocol": "ws-media-v1, ws-media-token.token",
            },
          }),
          { LAB_DB: database.d1, RUNTIME_WORKER: runtime.binding },
        );

      const refused = await attach(foreignOrigin);

      expect({ status: refused.status, body: await refused.json() }).toEqual({
        status: 403,
        body: { error: "lab_origin_forbidden" },
      });
      expect(forwarded).toEqual([]);

      const accepted = await attach(lab);

      expect(accepted.status).toBe(202);
      expect(forwarded).toEqual([{ origin: null, protocols: "ws-media-v1, ws-media-token.token" }]);
    } finally {
      database.close();
    }
  });
});
