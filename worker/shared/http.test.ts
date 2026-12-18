import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";

import { corsHeaders, jsonResponse, safeString, withoutUndefined } from "./http.ts";
import type { HttpEnvironment } from "./http.ts";
import { handleHealth } from "./routes/health.ts";

/** A made-up key of a real key's length. */
const fakeKey = (prefix: string) => `${prefix}${"fake-Key_0".repeat(4)}`;

describe("Shared HTTP helpers", () => {
  it("sends no Access-Control-Allow-Origin without a configured origin, whatever the request's origin", () => {
    const environment = {
      ASSETS: "test-assets-binding",
    };

    const headers = corsHeaders(
      new Request("https://example.test/health", { headers: { Origin: "https://page.test" } }),
      environment,
    );

    expect(headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect(headers.get("Access-Control-Allow-Methods")).toBe("GET,POST,PATCH,OPTIONS");
  });

  it("reads an origin binding that is not a string, or is hidden, as no configured origin", () => {
    const request = new Request("https://example.test/health", {
      headers: { Origin: "https://hidden.example.test" },
    });

    const malformedEnvironment: HttpEnvironment = new Proxy(
      {},
      {
        get: (_target, property) => (property === "ALLOWED_ORIGIN" ? 42 : undefined),
      },
    );

    const headers = corsHeaders(request, malformedEnvironment);

    const hiddenBindingHeaders = corsHeaders(
      request,
      new Proxy(
        { ALLOWED_ORIGIN: "https://hidden.example.test" },
        {
          has: () => false,
        },
      ),
    );

    expect(headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect(hiddenBindingHeaders.has("Access-Control-Allow-Origin")).toBe(false);
  });

  it("allows the configured origin only for a request from it", () => {
    const env = { ALLOWED_ORIGIN: "http://localhost:5173" };

    const from = (origin: string) =>
      corsHeaders(
        new Request("http://localhost:8795/health", { headers: { Origin: origin } }),
        env,
      );

    expect(from("http://localhost:5173").get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:5173",
    );
    expect(from("https://page.test").has("Access-Control-Allow-Origin")).toBe(false);
    expect(from("https://page.test").get("Vary")).toBe("Origin");
  });

  it("preserves configured CORS, JSON, cache and status, and serializes a held key as <redacted>", async () => {
    const origin = "https://product.example.test";

    const request = new Request("https://example.test/resource", {
      headers: {
        Origin: origin,
      },
    });

    const response = jsonResponse(
      request,
      { ALLOWED_ORIGIN: origin },
      { apiKey: Redacted.make(fakeKey("sk-")), note: "a task-based plan for week_1" },
      201,
    );

    expect(response.status).toBe(201);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    // A key is held `Redacted`, which serializes as `<redacted>`; every other word is kept.
    await expect(response.json()).resolves.toEqual({
      apiKey: "<redacted>",
      note: "a task-based plan for week_1",
    });
  });

  it("keeps health and scalar helper behavior stable", async () => {
    const response = handleHealth(
      new Request("https://example.test/health"),
      { RUNTIME_WORKER: "test-runtime-binding" },
      "runtime",
      { region: "local" },
    );

    await expect(response.json()).resolves.toEqual({
      ok: true,
      service: "runtime",
      region: "local",
    });
    expect(safeString("  value  ", "fallback")).toBe("value");
    expect(safeString(null, "fallback")).toBe("fallback");
    expect(withoutUndefined({ kept: true, dropped: undefined })).toEqual({ kept: true });
  });

  it("preserves own dictionary keys without changing object prototypes", () => {
    const secret = fakeKey("sk-");

    const input: unknown = JSON.parse(
      `{"__proto__":{"token":"${secret}"},"kept":true,"dropped":null}`,
    );

    const defined = withoutUndefined({
      ...Object.fromEntries(Object.entries(input ?? {})),
      dropped: undefined,
    });

    expect(Object.hasOwn(defined, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(defined)).toBe(Object.prototype);
    expect(JSON.stringify(defined)).toBe(`{"__proto__":{"token":"${secret}"},"kept":true}`);
  });
});
