/**
 * The Run's store reads its rows as the store wrote them, text, over an in-memory storage
 * (`memoryState.testing.ts`); a row it could not have written is undecodable like any other, so the
 * Run ends as `runtime_failed` (invariant 5). The Start and the call each decode on their own, so a
 * row that does not decode costs neither of them (invariant 4), and whether a call row is stored at
 * all is read apart from its decoding.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { createLifecycle } from "../lifecycle/lifecycle.ts";
import { createRecord } from "../record/record.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { HostPlatform } from "./services.ts";
import { RunStore, type Loaded } from "./store.ts";
import type { StoredStart } from "./storedState.ts";

/** Why the row a load found undecodable was refused; null when it found none. */
const reasonOf = (loaded: Loaded) =>
  loaded.kind === "undecodable" ? loaded.undecodable.reason : null;

/** A store over a new, empty object's storage, with that storage to write behind its back. */
function openStore() {
  const ctx = memoryHostState();

  const store = Effect.runSync(
    RunStore.make.pipe(Effect.provideService(HostPlatform, HostPlatform.of({ ctx, env: {} }))),
  );

  return { store, sql: ctx.storage.sql };
}

const start: StoredStart = {
  runId: "run-1",
  exchangeId: "exchange-1",
  selection: {
    conversation: { id: "provider-led", version: 1 },
    execution: { id: "realtime", version: 1 },
  },
  contract: "provider-led-input/v1",
  input: { instructions: "<instructions>" },
  settings: {},
  interruption: "allowed",
  deliveryTarget: { integration: "lab", context: { runId: "run-1" } },
  startupExpiresAt: 31_000,
  createdAt: 1_000,
  reply: null,
  workerVersion: null,
  diagnosticsContext: {},
};

/** A Run as the store keeps it once its call exists: its Start, its Lifecycle and its call. */
function storedRun() {
  const opened = openStore();
  const lifecycle = createLifecycle({ timeLimitMs: 60_000, closingAllowanceMs: 10_000 }, 1_000);
  opened.store.create(start, { lifecycle, record: createRecord() }, null);
  opened.store.keepCall({ callId: "rtc_run_1" });

  return opened;
}

describe("D30 · the Run's store", () => {
  it("D30 · a stored row that is not text is undecodable, as a row of an unknown version is", () => {
    const { store, sql } = openStore();

    sql.exec(
      "INSERT INTO interview_start (id, row) VALUES (1, ?)",
      new Uint8Array([123, 125]).buffer,
    );

    expect(store.load()).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "start", version: "unknown" },
      start: null,
    });
  });

  it("D30 · a Run whose Start and Lifecycle are of an older version, as a deploy that moved the shapes' version finds them, still names its call", () => {
    const { store, sql } = storedRun();

    for (const table of ["interview_start", "interview_lifecycle"])
      sql.exec(`UPDATE ${table} SET row = replace(row, '"version":9', '"version":8')`);

    const loaded = store.load();

    expect(loaded).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "start", version: "8" },
      start: null,
      call: { callId: "rtc_run_1" },
      callStored: true,
    });
    expect(reasonOf(loaded)).toContain("version");
  });

  it("D30 · a call that does not decode is reported, and the Start is kept", () => {
    const { store, sql } = storedRun();

    sql.exec(`UPDATE interview_call SET row = '{"kind":"call"'`);

    expect(store.load()).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "call", version: "unknown" },
      start,
      call: null,
      callStored: true,
    });
  });

  it("D30 · a failed Run keeps its Start, and a failure that does not decode keeps its Start and its call", () => {
    const { store, sql } = storedRun();
    const failure = { kind: "lifecycle", version: "8", reason: "<reason>", at: 2_000 };
    store.keepFailure(failure);

    expect(store.load()).toEqual({ kind: "failed", failure, start, callStored: true });

    sql.exec(`UPDATE interview_failure SET row = replace(row, '"version":9', '"version":8')`);

    const loaded = store.load();

    expect(loaded).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "failure", version: "8" },
      start,
      call: { callId: "rtc_run_1" },
      callStored: true,
    });
    expect(reasonOf(loaded)).toContain("version");
  });

  it("D30 · a Run that never got its call has none stored, undecodable or failed", () => {
    const { store, sql } = openStore();
    const lifecycle = createLifecycle({ timeLimitMs: 60_000, closingAllowanceMs: 10_000 }, 1_000);
    store.create(start, { lifecycle, record: createRecord() }, null);
    sql.exec(`UPDATE interview_lifecycle SET row = '{'`);

    expect(store.load()).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "lifecycle" },
      start,
      call: null,
      callStored: false,
    });

    const failure = { kind: "lifecycle", version: "unknown", reason: "<reason>", at: 2_000 };
    store.keepFailure(failure);

    expect(store.load()).toEqual({ kind: "failed", failure, start, callStored: false });
  });
});
