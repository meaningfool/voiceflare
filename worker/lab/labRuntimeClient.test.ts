import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { fakeRuntime } from "../runtime/testing/fakeRuntime.ts";
import { RuntimeRefused } from "../shared/contracts/runtime.ts";
import { callLabRuntime } from "./labRuntimeClient.ts";

describe("Lab's calls to Runtime", () => {
  const { binding } = fakeRuntime();

  it.effect("answer Runtime's value and its refusal as Runtime gave them", () =>
    Effect.gen(function* () {
      expect(yield* callLabRuntime(binding, () => Effect.succeed("value"))).toEqual({
        kind: "answered",
        value: "value",
      });
      expect(
        yield* callLabRuntime(binding, () =>
          Effect.fail(new RuntimeRefused({ status: 409, error: "conflict" })),
        ),
      ).toEqual({ kind: "refused", refusal: { status: 409, error: "conflict" } });
    }),
  );

  it.effect("count a call that ends in a defect as unanswered rather than failing whole", () =>
    Effect.gen(function* () {
      expect(
        yield* callLabRuntime(binding, () => Effect.die(new Error("unexpected defect"))),
      ).toEqual({ kind: "unanswered", reason: "service_binding_fetch_failed" });
    }),
  );

  it.effect("leave an interruption as it is", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(callLabRuntime(binding, () => Effect.interrupt));

      expect(Exit.hasInterrupts(exit)).toBe(true);
    }),
  );
});
