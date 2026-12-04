import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { readStoredSecret } from "./secretsStore.ts";

const unavailable = { event: "example_secret_unavailable", service: "example" };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a Secrets Store secret, read when an operation needs it", () => {
  it.effect("is the stored value when the store answers", () =>
    Effect.gen(function* () {
      const secret = yield* readStoredSecret(
        { get: () => Promise.resolve("sk_test_value") },
        unavailable,
      );

      expect(Option.map(secret, Redacted.value)).toEqual(Option.some("sk_test_value"));
    }),
  );

  it.effect("is missing, without a log, when the stage binds none", () =>
    Effect.gen(function* () {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

      expect(yield* readStoredSecret(undefined, unavailable)).toEqual(Option.none());
      expect(logged.mock.calls).toEqual([]);
    }),
  );

  it.effect("is missing, and logged as unavailable, when the store does not answer", () =>
    Effect.gen(function* () {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const secret = yield* readStoredSecret(
        { get: () => Promise.reject(new Error("store down")) },
        unavailable,
      );

      expect(secret).toEqual(Option.none());
      expect(logged.mock.calls).toEqual([
        ['{"event":"example_secret_unavailable","service":"example"}'],
      ]);
    }),
  );
});
