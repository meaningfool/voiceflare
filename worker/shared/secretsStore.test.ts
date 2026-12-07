import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { readStoredSecret, type SecretsStoreBinding } from "./secretsStore.ts";
import type { StructuredLogSink } from "./structuredLog.ts";

const unavailable = { event: "example_secret_unavailable", service: "example" };

/** Reads a secret with a structured log of the test's own, and what that log received. */
const readLogged = (binding: SecretsStoreBinding | undefined) =>
  Effect.gen(function* () {
    const logged: Parameters<StructuredLogSink["error"]>[0][] = [];

    const secret = yield* readStoredSecret(binding, unavailable, {
      error: (entry) => void logged.push(entry),
    });

    return { secret: Option.map(secret, Redacted.value), logged };
  });

describe("a Secrets Store secret, read when an operation needs it", () => {
  it.effect("is the stored value, without a log, when the store answers", () =>
    Effect.gen(function* () {
      expect(yield* readLogged({ get: () => Promise.resolve("sk_test_value") })).toEqual({
        secret: Option.some("sk_test_value"),
        logged: [],
      });
    }),
  );

  it.effect("is missing, without a log, when the stage binds none", () =>
    Effect.gen(function* () {
      expect(yield* readLogged(undefined)).toEqual({ secret: Option.none(), logged: [] });
    }),
  );

  it.effect("is missing, and logged as unavailable, when the store does not answer", () =>
    Effect.gen(function* () {
      expect(yield* readLogged({ get: () => Promise.reject(new Error("store down")) })).toEqual({
        secret: Option.none(),
        logged: [unavailable],
      });
    }),
  );
});
