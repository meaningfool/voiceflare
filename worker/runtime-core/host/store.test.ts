/**
 * The Run's store reads its rows as the store wrote them, text, over an in-memory storage
 * (`memoryState.testing.ts`); a row it could not have written is undecodable like any other, so the
 * Run ends as `runtime_failed` (invariant 5).
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { memoryHostState } from "./memoryState.testing.ts";
import { HostPlatform } from "./services.ts";
import { RunStore } from "./store.ts";

/** A store over a new, empty object's storage, with that storage to write behind its back. */
function openStore() {
  const ctx = memoryHostState();

  const store = Effect.runSync(
    RunStore.make.pipe(Effect.provideService(HostPlatform, HostPlatform.of({ ctx, env: {} }))),
  );

  return { store, sql: ctx.storage.sql };
}

describe("D30 · the Run's store", () => {
  it("D30 · a stored row that is not text is undecodable, as a row of an unknown version is", () => {
    const { store, sql } = openStore();

    sql.exec(
      "INSERT INTO interview_start (id, row) VALUES (1, ?)",
      new TextEncoder().encode("{}").buffer,
    );

    expect(store.load()).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "start", version: "unknown" },
      start: null,
    });
  });
});
