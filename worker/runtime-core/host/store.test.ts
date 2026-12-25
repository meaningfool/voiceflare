/**
 * The Run's store reads its rows as the store wrote them, text, over an in-memory storage
 * (`memoryState.testing.ts`); a row it could not have written is undecodable like any other, so the
 * Run ends as `runtime_failed` (invariant 5). The envelope, the Start and the call each decode on
 * their own, so a row that does not decode costs none of the others (invariant 4), and whether a call
 * row is stored at all is read apart from its decoding. The envelope is written once, with the Run's
 * creation, and whether the Run's delivery settled is one unversioned row. Each write creates the
 * tables it writes, with its first row, and the object's purge is one row of its own, which is never
 * moved.
 */
import { describe, expect, it } from "vitest";
import { Effect, Logger } from "effect";
import { createLifecycle } from "../lifecycle/lifecycle.ts";
import { createRecord, type RecordInput } from "../record/record.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { HostPlatform, type HostState } from "./services.ts";
import { namedBy, RunStore, type Loaded } from "./store.ts";
import { applicationDeliveryTarget } from "../../shared/contracts/runtimeDelivery.ts";
import type { StoredEnvelope, StoredStart } from "./storedState.ts";

/** Why the row a load found undecodable was refused; null when it found none. */
const reasonOf = (loaded: Loaded) =>
  loaded.kind === "undecodable" ? loaded.undecodable.reason : null;

/** The store an object opens over its storage when it wakes. */
const storeOver = (ctx: HostState) =>
  Effect.runSync(
    RunStore.make().pipe(Effect.provideService(HostPlatform, HostPlatform.of({ ctx, env: {} }))),
  );

/** A store over a new, empty object's storage, with that storage to write behind its back. */
function openStore() {
  const ctx = memoryHostState();

  return { store: storeOver(ctx), sql: ctx.storage.sql, ctx };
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
  deliveryTarget: applicationDeliveryTarget("run-1"),
  startupExpiresAt: 31_000,
  createdAt: 1_000,
  reply: null,
  workerVersion: "version-1",
  diagnosticsContext: {},
};

/** What the Run's envelope pins of that Start. */
const envelope: StoredEnvelope = {
  runId: "run-1",
  executionId: "realtime",
  deliveryTarget: applicationDeliveryTarget("run-1"),
  workerVersion: "version-1",
  createdAt: 1_000,
};

/** A Run as the store keeps it once its call exists: its Start, its Lifecycle and its call. */
function storedRun() {
  const opened = openStore();
  const lifecycle = createLifecycle(
    { timeLimitMs: 60_000, closingAllowanceMs: 10_000, silenceLimitMs: null },
    1_000,
  );
  opened.store.create(start, { lifecycle, record: createRecord() }, null);
  opened.store.keepCall({ callId: "rtc_run_1" });

  return opened;
}

describe("the Run's store", () => {
  it("a stored row that is not text is undecodable, as a row of an unknown version is", () => {
    const { store, sql } = storedRun();

    sql.exec("UPDATE run_start SET row = ?", new Uint8Array([123, 125]).buffer);

    expect(store.load()).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "start", version: "unknown" },
      start: null,
    });
  });

  it("a Run whose Start and Lifecycle are of a version this Runtime does not read still names its execution, its delivery target and its call", () => {
    const { store, sql } = storedRun();

    for (const table of ["run_start", "run_lifecycle"])
      sql.exec(`UPDATE ${table} SET row = replace(row, '"version":1', '"version":3')`);

    const loaded = store.load();

    expect(loaded).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "start", version: "3" },
      envelope,
      start: null,
      call: { callId: "rtc_run_1" },
      callStored: true,
      settled: false,
    });
    expect(reasonOf(loaded)).toContain("version");
  });

  it.each([
    ["does not decode", `UPDATE run_envelope SET row = '{"version":2}'`, "2"],
    ["is missing", "DELETE FROM run_envelope", "unknown"],
  ])(
    "a Run whose envelope %s is reported by it, first of all, and named by its Start",
    (_case, broken, version) => {
      const { store, sql } = storedRun();

      sql.exec(broken);
      sql.exec("UPDATE run_lifecycle SET row = '{'");

      const loaded = store.load();

      expect(loaded).toMatchObject({
        kind: "undecodable",
        undecodable: { kind: "envelope", version },
        envelope: null,
        start,
        call: { callId: "rtc_run_1" },
      });
      expect(namedBy({ envelope: null, start })).toEqual(envelope);
    },
  );

  it("a Run whose envelope names a delivery target with no integration is reported by it, and named by its Start, whose target names one", () => {
    const { store, sql } = storedRun();

    sql.exec(
      `UPDATE run_envelope SET row = replace(row, '"integration":"application"', '"integration":""')`,
    );
    const loaded = store.load();

    expect(loaded).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "envelope", version: "1" },
      envelope: null,
      start,
      call: { callId: "rtc_run_1" },
    });
    expect(reasonOf(loaded)).toContain('["integration"]');
    expect(namedBy({ envelope: null, start })).toEqual(envelope);
  });

  it("an object left with an envelope alone holds a Run, not nothing; with neither it nor a Start that decodes, nothing names it", () => {
    const { store, sql } = storedRun();

    sql.exec("DELETE FROM run_start");
    const alone = store.load();
    sql.exec("UPDATE run_envelope SET row = '{'");

    expect(alone).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "start", reason: "missing" },
      envelope,
    });
    expect(store.load()).toMatchObject({ kind: "undecodable", undecodable: { kind: "envelope" } });
    expect(namedBy({ envelope: null, start: null })).toBeNull();
  });

  it("a call that does not decode is reported, and the Start is kept", () => {
    const { store, sql } = storedRun();

    sql.exec(`UPDATE run_call SET row = '{"kind":"call"'`);

    expect(store.load()).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "call", version: "unknown" },
      envelope,
      start,
      call: null,
      callStored: true,
    });
  });

  it("a failed Run keeps its Start, and a failure that does not decode keeps its Start and its call", () => {
    const { store, sql } = storedRun();
    const failure = { kind: "lifecycle", version: "8", reason: "<reason>", at: 2_000 };
    store.keepFailure(failure);

    expect(store.load()).toEqual({
      kind: "failed",
      failure,
      envelope,
      start,
      callStored: true,
      settled: false,
    });

    sql.exec(`UPDATE run_failure SET row = replace(row, '"version":1', '"version":2')`);

    const loaded = store.load();

    expect(loaded).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "failure", version: "2" },
      envelope,
      start,
      call: { callId: "rtc_run_1" },
      callStored: true,
    });
    expect(reasonOf(loaded)).toContain("version");
  });

  it("a Run that never got its call has none stored, undecodable or failed", () => {
    const { store, sql } = openStore();
    const lifecycle = createLifecycle(
      { timeLimitMs: 60_000, closingAllowanceMs: 10_000, silenceLimitMs: null },
      1_000,
    );
    store.create(start, { lifecycle, record: createRecord() }, null);
    sql.exec(`UPDATE run_lifecycle SET row = '{'`);

    expect(store.load()).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "lifecycle" },
      start,
      call: null,
      callStored: false,
    });

    const failure = { kind: "lifecycle", version: "unknown", reason: "<reason>", at: 2_000 };
    store.keepFailure(failure);

    expect(store.load()).toMatchObject({ kind: "failed", failure, start, callStored: false });
  });

  it("the envelope is stored once, with the Run's creation: nothing stored after it changes it, and a second creation is refused whole", () => {
    const { store, sql } = openStore();
    const stored = () => sql.exec("SELECT row FROM run_envelope").toArray();

    store.create(start, created(), null);
    const first = stored();
    store.keepStart({ ...start, workerVersion: "version-2", deliveryTarget: null });
    store.keepCall({ callId: "rtc_run_1" });
    store.writePass({ lifecycle: created().lifecycle, recordChange: answered("item-1") });
    store.markSettled(2_000);
    store.keepFailure({ kind: "lifecycle", version: "8", reason: "<reason>", at: 2_000 });

    expect(first.map(({ row }): unknown => JSON.parse(String(row)))).toEqual([
      { kind: "envelope", version: 1, value: envelope },
    ]);
    expect(() => store.create({ ...start, runId: "run-2" }, created(), null)).toThrow();
    expect(stored()).toEqual(first);
    expect(store.load()).toMatchObject({ start: { runId: "run-1" } });
  });

  it("a pass that settles the Run's delivery stores its marker in its own transaction: both commit, or neither does", () => {
    const { store, sql } = storedRun();
    const lifecycleRow = () => sql.exec("SELECT row FROM run_lifecycle").toArray();
    const before = lifecycleRow();
    const settling = {
      lifecycle: { ...created().lifecycle, phase: "delivered" as const },
      recordChange: answered("item-1"),
      settledAt: 3_000,
    };

    const allow = refuseTable(sql, "run_settled");
    expect(() => store.writePass(settling)).toThrow("run_settled");
    expect({ lifecycle: lifecycleRow(), record: tablesOf(sql).includes("run_record") }).toEqual({
      lifecycle: before,
      record: false,
    });
    expect(store.load()).toMatchObject({ kind: "run", settled: false });

    allow();
    store.writePass(settling);
    expect(store.load()).toMatchObject({
      kind: "run",
      stored: { lifecycle: { phase: "delivered" } },
      changes: [answered("item-1")],
      settled: true,
    });
    expect(sql.exec("SELECT * FROM run_settled").toArray()).toEqual([{ id: 1, settled_at: 3_000 }]);
  });

  it("a Run's settled delivery is one row, kept from the first time and read apart from every other row", () => {
    const { store, sql, ctx } = storedRun();
    const before = store.load();

    store.markSettled(2_000);
    storeOver(ctx).markSettled(9_000);
    const decodable = storeOver(ctx).load();

    for (const table of ["run_envelope", "run_start", "run_lifecycle", "run_call"])
      sql.exec(`UPDATE ${table} SET row = '{'`);

    expect(before).toMatchObject({ kind: "run", settled: false });
    expect(decodable).toMatchObject({ kind: "run", settled: true });
    expect(store.load()).toMatchObject({ kind: "undecodable", settled: true });
    expect(sql.exec("SELECT * FROM run_settled").toArray()).toEqual([{ id: 1, settled_at: 2_000 }]);
  });
});

type Sql = HostState["storage"]["sql"];

/** The tables an object holds, by name, SQLite's own included. */
const tablesOf = (sql: Sql) =>
  sql
    .exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .toArray()
    .flatMap(({ name }) => (typeof name === "string" ? [name] : []));

/** A Record change filing one participant's words. */
const answered = (commitId: string): RecordInput => ({
  fact: { kind: "participant_text", commitId, step: "opening", text: "<answer>", ignored: false },
  cut: [],
  warnings: [],
  diagnostic: null,
  ended: null,
});

const created = () => ({
  lifecycle: createLifecycle(
    { timeLimitMs: 60_000, closingAllowanceMs: 10_000, silenceLimitMs: null },
    1_000,
  ),
  record: createRecord(),
});

/**
 * Makes the next creation of `table` fail, by giving its name to an index of a table that is not
 * the store's; answers how to let it through again.
 */
function refuseTable(sql: Sql, table: string) {
  sql.exec("CREATE TABLE IF NOT EXISTS other (value TEXT)");
  sql.exec(`CREATE INDEX ${table} ON other (value)`);

  return () => sql.exec(`DROP INDEX ${table}`);
}

describe("the store's tables, created with the first row each holds", () => {
  it("an object that stored nothing holds no table, whatever is read of it", () => {
    const { store, sql } = openStore();

    expect({
      loaded: store.load(),
      fenced: store.fenced(),
      purgeAt: store.purgeAt(),
      holdsTables: store.hasUserTables(),
      saved: store.saved(),
      tables: tablesOf(sql),
    }).toEqual({
      loaded: { kind: "empty" },
      fenced: false,
      purgeAt: null,
      holdsTables: false,
      saved: { saves: 0, bytes: 0, largest: 0, rowsWritten: 0 },
      tables: [],
    });
  });

  it("counts the rows every one of its statements wrote, as the storage counts them, whatever they are for", () => {
    const ctx = memoryHostState();
    let written = 0;

    const store = storeOver({
      ...ctx,
      storage: {
        ...ctx.storage,
        sql: {
          exec: (query, ...bindings) => {
            const cursor = ctx.storage.sql.exec(query, ...bindings);
            written += cursor.rowsWritten;

            return cursor;
          },
        },
      },
    });

    const failure = { kind: "lifecycle", version: "8", reason: "<reason>", at: 2_000 };

    const counts = [
      () => Effect.runSync(store.trySchedulePurge(1_000)),
      () => store.create(start, created(), answered("item-1")),
      () => store.keepStart(start),
      () => store.keepCall({ callId: "rtc_run_1" }),
      () => store.writePass({ lifecycle: created().lifecycle, recordChange: answered("item-2") }),
      () => store.keepFailure(failure),
      () => store.markSettled(3_000),
      () => store.keepFence({ runId: "run-1" }, null),
      () => store.keepFence({ runId: "run-1" }, 4_000),
    ].map((write) => {
      const before = { counted: store.saved().rowsWritten, written };
      write();

      return {
        counted: store.saved().rowsWritten - before.counted,
        written: written - before.written,
      };
    });

    expect(counts.map(({ counted }) => counted)).toEqual(counts.map((each) => each.written));
    expect(counts.filter((each) => each.written === 0)).toEqual([]);
  });

  it("each write creates the tables it writes, and no other", () => {
    const { store, sql } = openStore();
    const held = [];

    store.create(start, created(), null);
    held.push(tablesOf(sql));
    store.keepCall({ callId: "rtc_run_1" });
    held.push(tablesOf(sql));
    store.writePass({ lifecycle: null, recordChange: answered("item-1") });
    held.push(tablesOf(sql));
    store.keepFailure({ kind: "lifecycle", version: "8", reason: "<reason>", at: 2_000 });
    held.push(tablesOf(sql));
    store.markSettled(3_000);
    held.push(tablesOf(sql));

    const fenced = openStore();
    fenced.store.keepFence({ runId: "run-1" }, null);

    expect({ held, fenced: tablesOf(fenced.sql), holds: fenced.store.hasUserTables() }).toEqual({
      held: [
        ["run_envelope", "run_lifecycle", "run_start"],
        ["run_call", "run_envelope", "run_lifecycle", "run_start"],
        ["run_call", "run_envelope", "run_lifecycle", "run_record", "run_start"],
        ["run_call", "run_envelope", "run_failure", "run_lifecycle", "run_record", "run_start"],
        [
          "run_call",
          "run_envelope",
          "run_failure",
          "run_lifecycle",
          "run_record",
          "run_settled",
          "run_start",
        ],
      ],
      fenced: ["run_fence"],
      holds: true,
    });
  });

  it("a write that fails leaves none of its tables, and the next one creates them", () => {
    const { store, sql } = openStore();
    const allow = refuseTable(sql, "run_record");

    expect(() => store.create(start, created(), answered("item-1"))).toThrow("run_record");
    expect(tablesOf(sql)).toEqual(["other"]);

    allow();
    store.create(start, created(), answered("item-1"));

    expect(store.load()).toMatchObject({ kind: "run", changes: [answered("item-1")] });
  });

  it("Record changes load in the order they were filed, across the object's lives, with no sequence table", () => {
    const { store, sql, ctx } = openStore();
    store.create(start, created(), answered("item-1"));
    store.writePass({ lifecycle: null, recordChange: answered("item-2") });
    const woken = storeOver(ctx);
    woken.writePass({ lifecycle: null, recordChange: answered("item-3") });

    expect(woken.load()).toMatchObject({
      changes: [answered("item-1"), answered("item-2"), answered("item-3")],
    });
    expect(sql.exec("SELECT seq FROM run_record ORDER BY seq").toArray()).toEqual([
      { seq: 1 },
      { seq: 2 },
      { seq: 3 },
    ]);
    expect(tablesOf(sql)).toEqual(["run_envelope", "run_lifecycle", "run_record", "run_start"]);
  });
});

/** Schedules the purge, quietly: whether one is stored now. */
const schedule = (store: ReturnType<typeof storeOver>, at: number) =>
  Effect.runSync(store.trySchedulePurge(at).pipe(Effect.provide(Logger.layer([]))));

describe("the object's purge, as the store schedules it", () => {
  it("a purge scheduled is never moved, by this life of the object or a later one", () => {
    const { store, ctx } = openStore();
    store.keepFence({ runId: "run-1" }, null);

    const first = { stored: schedule(store, 5_000), at: store.purgeAt() };
    const again = { stored: schedule(store, 9_000), at: store.purgeAt() };
    const woken = storeOver(ctx);
    const later = { stored: schedule(woken, 12_000), at: woken.purgeAt() };

    const kept = { stored: true, at: 5_000 };
    expect([first, again, later]).toEqual([kept, kept, kept]);
  });

  it("a Run's creation cancels the purge scheduled before it, and only if it is stored", () => {
    const { store, sql, ctx } = openStore();
    schedule(store, 5_000);
    const allow = refuseTable(sql, "run_start");

    expect(() => store.create(start, created(), null)).toThrow("run_start");
    expect(store.purgeAt()).toBe(5_000);

    allow();
    store.create(start, created(), null);

    expect({ now: store.purgeAt(), woken: storeOver(ctx).purgeAt() }).toEqual({
      now: null,
      woken: null,
    });
  });

  it("a purge that cannot be stored is reported, never thrown, and can be scheduled later", () => {
    const { store, sql } = openStore();
    const allow = refuseTable(sql, "run_purge");
    const refused = { stored: schedule(store, 5_000), at: store.purgeAt() };

    allow();

    expect({ refused, later: schedule(store, 9_000), at: store.purgeAt() }).toEqual({
      refused: { stored: false, at: null },
      later: true,
      at: 9_000,
    });
  });

  it("a purge whose row does not decode is long due", () => {
    const { store, sql, ctx } = openStore();
    schedule(store, 5_000);
    sql.exec("UPDATE run_purge SET purge_at = 'never'");

    expect(storeOver(ctx).purgeAt()).toBeLessThan(5_000);
  });

  it("a fence stored with its purge schedules it, puts off an earlier one, never brings a later one forward, and replaces one that does not decode", () => {
    const { store, sql, ctx } = openStore();
    store.keepFence({ runId: "run-1" }, 5_000);
    const first = store.purgeAt();

    // The schedule an earlier refusal left, past or near, is put off to the fence's.
    store.keepFence({ runId: "run-1" }, 9_000);
    const putOff = { now: store.purgeAt(), woken: storeOver(ctx).purgeAt() };

    store.keepFence({ runId: "run-1" }, 7_000);
    const kept = store.purgeAt();

    sql.exec("UPDATE run_purge SET purge_at = 'never'");
    const woken = storeOver(ctx);
    woken.keepFence({ runId: "run-1" }, 8_000);

    expect({ first, putOff, kept, replaced: woken.purgeAt(), fenced: woken.fenced() }).toEqual({
      first: 5_000,
      putOff: { now: 9_000, woken: 9_000 },
      kept: 9_000,
      replaced: 8_000,
      fenced: true,
    });
  });

  it("a fence stored with no purge, as the local Runtime stores it, leaves the schedule as it is", () => {
    const { store, sql } = openStore();
    store.keepFence({ runId: "run-1" }, null);
    const none = tablesOf(sql);
    schedule(store, 5_000);
    store.keepFence({ runId: "run-1" }, null);

    expect({ none, at: store.purgeAt() }).toEqual({ none: ["run_fence"], at: 5_000 });
  });

  it("a fence whose purge cannot be stored is not stored either, and throws", () => {
    const { store, sql } = openStore();
    const allow = refuseTable(sql, "run_purge");

    expect(() => store.keepFence({ runId: "run-1" }, 5_000)).toThrow("run_purge");
    expect({ fenced: store.fenced(), tables: tablesOf(sql) }).toEqual({
      fenced: false,
      tables: ["other"],
    });

    allow();
  });
});

describe("the store, once its object's storage was deleted behind it", () => {
  it("forgets what it saved, as a store opened on the empty object would know none", async () => {
    const { store, ctx } = openStore();
    store.create(start, created(), answered("item-1"));
    store.markSettled(3_000);
    const before = store.saved();
    await ctx.storage.deleteAll();
    store.reset();

    expect(before.saves).toBeGreaterThan(0);
    expect({ saved: store.saved(), loaded: store.load(), purgeAt: store.purgeAt() }).toEqual({
      saved: { saves: 0, bytes: 0, largest: 0, rowsWritten: 0 },
      loaded: { kind: "empty" },
      purgeAt: null,
    });
  });
});
