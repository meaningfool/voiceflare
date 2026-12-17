import { describe, expect, it } from "vitest";

import { corsHeaders, jsonResponse, redactSecrets, safeString, withoutUndefined } from "./http.ts";
import type { HttpEnvironment } from "./http.ts";
import { handleHealth } from "./routes/health.ts";

/** A made-up key of a real key's length. */
const fakeKey = (prefix: string) => `${prefix}${"fake-Key_0".repeat(4)}`;

describe("Shared HTTP helpers", () => {
  it("uses wildcard CORS for Worker environments without an origin binding", () => {
    const environment = {
      ASSETS: "test-assets-binding",
    };

    const headers = corsHeaders(new Request("https://example.test/health"), environment);

    expect(headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(headers.get("Access-Control-Allow-Methods")).toBe("GET,POST,PATCH,OPTIONS");
  });

  it("keeps invalid origin bindings on the wildcard fallback", () => {
    const malformedEnvironment: HttpEnvironment = new Proxy(
      {},
      {
        get: (_target, property) => (property === "ALLOWED_ORIGIN" ? 42 : undefined),
      },
    );

    const headers = corsHeaders(new Request("https://example.test/health"), malformedEnvironment);

    const hiddenBindingHeaders = corsHeaders(
      new Request("https://example.test/health"),
      new Proxy(
        { ALLOWED_ORIGIN: "https://hidden.example.test" },
        {
          has: () => false,
        },
      ),
    );

    expect(headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(hiddenBindingHeaders.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("preserves configured CORS, JSON, cache, status, and redaction behavior", async () => {
    const origin = "https://product.example.test";

    const request = new Request("https://example.test/resource", {
      headers: {
        Origin: origin,
      },
    });

    const response = jsonResponse(
      request,
      { ALLOWED_ORIGIN: origin },
      {
        apiKey: fakeKey("sk-"),
        ephemeralKey: fakeKey("ek_"),
      },
      201,
    );

    expect(response.status).toBe(201);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      apiKey: "sk-redacted",
      ephemeralKey: "ek_redacted",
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
    expect(redactSecrets([fakeKey("sk-"), { token: fakeKey("ek_") }])).toEqual([
      "sk-redacted",
      { token: "ek_redacted" },
    ]);
    expect(redactSecrets(undefined)).toBeUndefined();
  });

  it("redacts a provider key of a real length wherever a word can start", () => {
    for (const [prefix, redacted] of [
      ["sk-", "sk-redacted"],
      ["sk-proj-", "sk-redacted"],
      ["sk-svcacct-", "sk-redacted"],
      ["ek_", "ek_redacted"],
      ["csk-", "csk-redacted"],
    ] as const) {
      const secret = fakeKey(prefix);

      for (const around of [
        ["", ""],
        ["Authorization: Bearer ", ""],
        ["Incorrect API key provided: ", ". Check it."],
        ['{"key":"', '"}'],
        ["?key=", "&model=fake"],
        ["(", ")"],
        ["refused\n", "\n"],
      ])
        expect(redactSecrets(around.join(secret))).toBe(around.join(redacted));

      expect(redactSecrets(`${secret} then ${secret}`)).toBe(`${redacted} then ${redacted}`);
    }

    // The shortest key redacted has 20 characters after its prefix.
    expect(redactSecrets(`sk-${"a".repeat(20)}`)).toBe("sk-redacted");
    expect(redactSecrets(`sk-${"a".repeat(19)}`)).toBe(`sk-${"a".repeat(19)}`);
  });

  it("keeps ordinary words that hold a key's prefix", () => {
    for (const words of [
      "task-based",
      "risk-free",
      "Ask-me-anything",
      "week_1",
      "help-desk-style",
      "a desk-side, disk-backed, task-oriented and risk-adjusted plan",
      "a risk-adjusted-return-on-capital-weighted average",
      "task-management-and-prioritisation-workshop",
      "week_1_introduction_and_objectives_review",
      "sk-learn, ek_1 and csk-team",
    ])
      expect(redactSecrets(words)).toBe(words);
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
    expect(redactSecrets(defined)).toEqual(
      JSON.parse('{"__proto__":{"token":"sk-redacted"},"kept":true}'),
    );
    expect(Object.getPrototypeOf(redactSecrets(defined))).toBe(Object.prototype);
    expect(JSON.stringify(defined)).toBe(`{"__proto__":{"token":"${secret}"},"kept":true}`);
  });
});
