/**
 * The Run's store reads its rows as the store wrote them, text, over an in-memory storage
 * (`memoryState.testing.ts`); a row it could not have written is undecodable like any other, so the
 * Run ends as `runtime_failed` (invariant 5). The Start and the call each decode on their own, so a
 * row that does not decode costs neither of them (invariant 4), and whether a call row is stored at
 * all is read apart from its decoding. An object created before #76 holds the tables under their
 * former names: the store renames them in place when it opens, all or none, and reads every row as
 * it was stored.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { createLifecycle } from "../lifecycle/lifecycle.ts";
import { createRecord, type RecordFact, type RecordInput } from "../record/record.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { HostPlatform, type HostState } from "./services.ts";
import { RunStore, type Loaded } from "./store.ts";
import { applicationDeliveryTarget } from "../../shared/contracts/runtimeDelivery.ts";
import type { StoredStart } from "./storedState.ts";

/** Why the row a load found undecodable was refused; null when it found none. */
const reasonOf = (loaded: Loaded) =>
  loaded.kind === "undecodable" ? loaded.undecodable.reason : null;

/** The store an object opens over its storage when it wakes. */
const storeOver = (ctx: HostState) =>
  Effect.runSync(
    RunStore.make.pipe(Effect.provideService(HostPlatform, HostPlatform.of({ ctx, env: {} }))),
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
  workerVersion: null,
  diagnosticsContext: {},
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
    const { store, sql } = openStore();

    sql.exec("INSERT INTO run_start (id, row) VALUES (1, ?)", new Uint8Array([123, 125]).buffer);

    expect(store.load()).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "start", version: "unknown" },
      start: null,
    });
  });

  it("a Run whose Start and Lifecycle are of an older version, as a deploy that moved the shapes' version finds them, still names its call", () => {
    const { store, sql } = storedRun();

    for (const table of ["run_start", "run_lifecycle"])
      sql.exec(`UPDATE ${table} SET row = replace(row, '"version":12', '"version":11')`);

    const loaded = store.load();

    expect(loaded).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "start", version: "11" },
      start: null,
      call: { callId: "rtc_run_1" },
      callStored: true,
    });
    expect(reasonOf(loaded)).toContain("version");
  });

  it("a call that does not decode is reported, and the Start is kept", () => {
    const { store, sql } = storedRun();

    sql.exec(`UPDATE run_call SET row = '{"kind":"call"'`);

    expect(store.load()).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "call", version: "unknown" },
      start,
      call: null,
      callStored: true,
    });
  });

  it("a failed Run keeps its Start, and a failure that does not decode keeps its Start and its call", () => {
    const { store, sql } = storedRun();
    const failure = { kind: "lifecycle", version: "8", reason: "<reason>", at: 2_000 };
    store.keepFailure(failure);

    expect(store.load()).toEqual({ kind: "failed", failure, start, callStored: true });

    sql.exec(`UPDATE run_failure SET row = replace(row, '"version":12', '"version":11')`);

    const loaded = store.load();

    expect(loaded).toMatchObject({
      kind: "undecodable",
      undecodable: { kind: "failure", version: "11" },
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

    expect(store.load()).toEqual({ kind: "failed", failure, start, callStored: false });
  });
});

/** Each table's name before #76, by its name now. */
const formerNames = {
  run_start: "interview_start",
  run_lifecycle: "interview_lifecycle",
  run_record: "interview_record",
  run_call: "interview_call",
  run_failure: "interview_failure",
  run_fence: "interview_fence",
} as const;

type Sql = HostState["storage"]["sql"];

/** The tables an object holds, by name, SQLite's own excepted. */
const tablesOf = (sql: Sql) =>
  sql
    .exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .toArray()
    .flatMap(({ name }) => (typeof name === "string" ? [name] : []));

/** Every row of every table an object holds, by table, in the order each was stored. */
const rowsOf = (sql: Sql) =>
  Object.fromEntries(
    tablesOf(sql).map((table) => [
      table,
      sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray(),
    ]),
  );

/** Puts an object's tables under the names they had before #76, as an object created then holds them. */
function asBeforeTheRename(sql: Sql) {
  for (const [table, former] of Object.entries(formerNames))
    if (tablesOf(sql).includes(table)) sql.exec(`ALTER TABLE ${table} RENAME TO ${former}`);
}

/** A Record change filing one fact. */
const filing = (fact: RecordFact): RecordInput => ({
  fact,
  cut: [],
  warnings: [],
  diagnostic: null,
  ended: null,
});

/** A Run in progress, as the store keeps it: its Start, its Lifecycle, its Record and its call. */
function runInProgress() {
  const opened = openStore();
  const lifecycle = createLifecycle(
    { timeLimitMs: 60_000, closingAllowanceMs: 10_000, silenceLimitMs: null },
    1_000,
  );
  opened.store.create(
    start,
    { lifecycle, record: createRecord() },
    filing({ kind: "agent_text", outputId: "out-1", step: "opening", text: "<opening>" }),
  );
  opened.store.keepCall({ callId: "rtc_run_1" });
  opened.store.writePass({
    lifecycle: null,
    recordChange: filing({
      kind: "participant_text",
      commitId: "item-1",
      step: "opening",
      text: "<answer>",
      ignored: false,
    }),
  });

  return opened;
}

const objects = [
  { name: "a Run in progress", stored: runInProgress },
  {
    name: "a failed Run, with its failure",
    stored: () => {
      const opened = runInProgress();
      opened.store.keepFailure({ kind: "lifecycle", version: "8", reason: "<reason>", at: 2_000 });

      return opened;
    },
  },
  {
    name: "an object fenced before any Start",
    stored: () => {
      const opened = openStore();
      opened.store.keepFence({ runId: "run-1" });

      return opened;
    },
  },
  {
    name: "a Run in progress stored before the fence's table existed",
    stored: () => {
      const opened = runInProgress();
      opened.sql.exec("DROP TABLE run_fence");

      return opened;
    },
  },
];

describe("#76 · the Run's tables, renamed in place", () => {
  it("#76 · an object created fresh holds the Run's six tables, empty, and nothing else", () => {
    const { store, sql } = openStore();

    expect({ tables: tablesOf(sql), loaded: store.load() }).toEqual({
      tables: Object.keys(formerNames).toSorted(),
      loaded: { kind: "empty" },
    });
  });

  it.each(objects)(
    "#76 · $name, held under the tables' former names, keeps every row and loads as it did",
    ({ stored }) => {
      const { store, sql, ctx } = stored();
      const kept = { loaded: store.load(), rows: rowsOf(sql) };
      asBeforeTheRename(sql);

      const woken = storeOver(ctx);

      expect({
        loaded: woken.load(),
        rows: rowsOf(sql),
        fenced: woken.fenced(),
        saved: woken.saved(),
      }).toEqual({
        ...kept,
        rows: { ...Object.fromEntries(Object.keys(formerNames).map((t) => [t, []])), ...kept.rows },
        fenced: kept.rows.run_fence !== undefined && kept.rows.run_fence.length > 0,
        saved: { saves: 0, bytes: 0, largest: 0 },
      });
    },
  );

  it("#76 · a Run in progress files its next Record change after the ones it kept under the former names", () => {
    const { sql, ctx } = runInProgress();
    asBeforeTheRename(sql);

    const woken = storeOver(ctx);
    const next = filing({
      kind: "participant_commit",
      commitId: "item-2",
      step: "q-1",
      ignored: false,
    });
    woken.writePass({ lifecycle: null, recordChange: next });

    const loaded = woken.load();

    expect(loaded.kind === "run" ? loaded.changes.map(({ fact }) => fact?.kind) : loaded).toEqual([
      "agent_text",
      "participant_text",
      "participant_commit",
    ]);
  });

  it("#76 · a rename that fails renames nothing: the object keeps every table under its former name, and the store does not open", () => {
    const { sql, ctx } = runInProgress();
    asBeforeTheRename(sql);
    // An index already takes the name the call's table moves to, so its rename fails after the
    // Start's, the Lifecycle's and the Record's.
    sql.exec("CREATE INDEX run_call ON interview_start (row)");

    expect(() => storeOver(ctx)).toThrow("run_call");
    expect(tablesOf(sql)).toEqual(Object.values(formerNames).toSorted());
  });
});
