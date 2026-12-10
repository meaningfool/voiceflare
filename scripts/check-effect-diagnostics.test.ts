import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectEffectEdgeViolations,
  collectEffectRuleCatalogViolations,
  collectRuntimeClockViolations,
} from "./check-effect-diagnostics.ts";

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function write(root: string, file: string, source: string) {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), source);
}

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "effect-scope-"));
  temporary.push(root);

  return root;
}

/** Each style of Effect code the project uses, with one `READ` in it. */
const styles = [
  { style: "Effect.gen", code: "Effect.gen(function* () { return READ; })" },
  {
    style: "instance alias with Effect.gen",
    code: "new (class { value = 1; read() { const self = this; return Effect.gen(function* () { return READ + self.value; }); } })().read()",
  },
  { style: "Effect.sync", code: "Effect.sync(() => READ)" },
  { style: "Effect.suspend", code: "Effect.suspend(() => Effect.succeed(READ))" },
  { style: "Effect.promise", code: "Effect.promise(async () => READ)" },
  {
    style: "Effect.tryPromise",
    code: "Effect.tryPromise({ try: async () => READ, catch: () => new Error() })",
  },
  { style: "Effect.try", code: "Effect.try({ try: () => READ, catch: () => new Error() })" },
  { style: "pipe with Effect.map", code: "Effect.void.pipe(Effect.map(() => READ))" },
  {
    style: "pipe with Effect.flatMap",
    code: "pipe(Effect.void, Effect.flatMap(() => Effect.succeed(READ)))",
  },
  { style: "Effect.andThen", code: "Effect.andThen(Effect.void, () => Effect.succeed(READ))" },
  { style: "Effect.tap", code: "Effect.void.pipe(Effect.tap(() => Effect.succeed(READ)))" },
  {
    style: "Effect.catch",
    code: "Effect.fail(new Error()).pipe(Effect.catch(() => Effect.succeed(READ)))",
  },
  {
    style: "Effect.acquireUseRelease",
    code: "Effect.acquireUseRelease(Effect.void, () => Effect.succeed(READ), () => Effect.void)",
  },
  { style: "Effect.clockWith", code: "Effect.clockWith(() => Effect.succeed(READ))" },
  {
    style: "Stream.mapEffect",
    code: "Stream.succeed(1).pipe(Stream.mapEffect(() => Effect.succeed(READ)))",
  },
  {
    style: "Stream.runForEach",
    code: "Stream.runForEach(Stream.succeed(1), () => Effect.succeed(READ))",
  },
  {
    style: "Layer.effect",
    code: "Layer.effect(Probe, Effect.gen(function* () { return READ; }))",
  },
] as const;

/** A probe module with one style per line, from line 4 on. */
function probe(read: string) {
  return [
    'import { Context, Effect, Layer, Stream, pipe } from "effect";',
    'class Probe extends Context.Service<Probe, number>()("probe/Probe") {}',
    "export const probes = [",
    ...styles.map(({ code }) => `  ${code.replaceAll("READ", read)},`),
    "];",
    "export const outside = () => Date.now();",
    "",
  ].join("\n");
}

const styleLine = (index: number) => index + 4;
const outsideLine = styles.length + 5;

describe("Effect rule catalog", () => {
  it("requires a severity for every shipped rule, and a reason for every rule turned off", () => {
    expect(
      collectEffectRuleCatalogViolations({
        configured: {
          "typescript/no-explicit-any": "error",
          "effecttsgo/floating-effect": "error",
          "effecttsgo/async-function": "off",
          "effecttsgo/global-date": "off",
          "effecttsgo/flat-map-to-map": "warn",
          "effecttsgo/retired-rule": "warn",
        },
        shipped: [
          "effecttsgo/async-function",
          "effecttsgo/flat-map-to-map",
          "effecttsgo/floating-effect",
          "effecttsgo/global-date",
          "effecttsgo/new-rule",
        ],
        reasons: {
          "effecttsgo/async-function": "Worker entries are async.",
          "effecttsgo/flat-map-to-map": "A stale reason.",
        },
      }),
    ).toEqual([
      "effecttsgo/new-rule ships with @effect/tsgo, but the lint policy names no severity.",
      "effecttsgo/retired-rule is in the lint policy, but @effect/tsgo no longer ships it.",
      "effecttsgo/global-date is off without a reason in effectRulesOff.",
      "effectRulesOff gives a reason for effecttsgo/flat-map-to-map, which the lint policy keeps on.",
    ]);
  });

  it("refuses a schema it cannot read any rules from", () => {
    expect(
      collectEffectRuleCatalogViolations({
        configured: { "effecttsgo/floating-effect": "error" },
        shipped: [],
        reasons: {},
      }),
    ).toEqual([
      "The @effect/tsgo oxlint schema lists no effecttsgo rules; its layout has changed.",
    ]);
  });
});

describe("Runtime and Lab Worker clock reads that lint does not see", () => {
  it("reports each in Runtime and Lab Worker code and leaves the reads lint reports to it", async () => {
    const root = await temporaryRoot();

    const source = [
      "export const reads = () => [",
      "  Date(),",
      "  globalThis.Date(),",
      "  performance.now(),",
      "  globalThis.performance.now(),",
      "  Date.now,",
      "  performance.now,",
      "  Date.now(),",
      "  new Date(),",
      '  new Date("2026-11-01T00:00:00Z"),',
      "];",
      "export const later = (now = Date.now) => now();",
    ].join("\n");

    const owners = [
      "worker/providers/openaiRealtime/probe.ts",
      "worker/media/probe.ts",
      "worker/runtime-core/host/probe.ts",
      "worker/runtime/probe.ts",
      "worker/runtimeProbe.ts",
      "worker/lab/persistence/probe.ts",
      "worker/labProbe.ts",
    ];

    for (const file of owners) await write(root, file, source);
    await write(root, "worker/providers/openaiRealtime/probe.test.ts", source);
    await write(root, "worker/providers/openaiRealtime/testing/probe.ts", source);
    await write(root, "worker/media/probe.test.ts", source);
    await write(root, "worker/runtime-core/host/probe.worker.testing.ts", source);
    await write(root, "worker/lab/testing/probe.ts", source);
    await write(root, "worker/shared/probe.ts", source);

    const reported = (file: string) => [
      `${file}:2 (reads) calls Date(); ${clockRule}`,
      `${file}:3 (reads) calls Date(); ${clockRule}`,
      `${file}:4 (reads) calls performance.now(); ${clockRule}`,
      `${file}:5 (reads) calls performance.now(); ${clockRule}`,
      `${file}:6 (reads) passes Date.now as a value; ${clockRule}`,
      `${file}:7 (reads) passes performance.now as a value; ${clockRule}`,
      `${file}:12 (later) passes Date.now as a value; ${clockRule}`,
    ];

    expect(collectRuntimeClockViolations({ root, freezes: [] }).toSorted()).toEqual(
      owners.flatMap(reported).toSorted(),
    );
  });
});

const clockRule = "Runtime and Lab Worker code reads the time from Effect's Clock.";

/** One form of each crossing, as the report names it. */
const crossingForms = [
  {
    code: "Effect.promise(async () => 1)",
    text: "turns a promise into Effect with Effect.promise",
  },
  {
    code: "Effect.tryPromise(async () => 1)",
    text: "turns a promise into Effect with Effect.tryPromise",
  },
  { code: "Effect.runPromise(Effect.void)", text: "launches Effect with Effect.runPromise" },
  { code: "Effect.runSync(Effect.void)", text: "launches Effect with Effect.runSync" },
  { code: "Effect.runFork(Effect.void)", text: "launches Effect with Effect.runFork" },
  {
    code: "Effect.runPromiseExit(Effect.void)",
    text: "launches Effect with Effect.runPromiseExit",
  },
  { code: "Effect.runSyncExit(Effect.void)", text: "launches Effect with Effect.runSyncExit" },
  { code: "Effect.runCallback(Effect.void)", text: "launches Effect with Effect.runCallback" },
  {
    code: "Effect.runPromiseWith(Context.empty())(Effect.void)",
    text: "launches Effect with Effect.runPromiseWith",
  },
  {
    code: "ManagedRuntime.make(Layer.empty).runPromise(Effect.void)",
    text: "launches Effect with a runtime's runPromise",
  },
  { code: "runtime.runSync(Effect.void)", text: "launches Effect with a runtime's runSync" },
  { code: "Deferred.makeUnsafe()", text: "uses the escape hatch Deferred.makeUnsafe" },
  { code: "Queue.offerUnsafe(queue, 1)", text: "uses the escape hatch Queue.offerUnsafe" },
  {
    code: "clock.currentTimeMillisUnsafe()",
    text: "uses the escape hatch clock.currentTimeMillisUnsafe",
  },
] as const;

/** A probe module with the crossing in each style of Effect code, then outside Effect code. */
function crossingProbe(crossing: string) {
  return probe(crossing).replace(
    "export const outside = () => Date.now();",
    `export const outside = () => ${crossing};`,
  );
}

const crossingReport = (file: string, line: number, within: string, text: string) =>
  `${file}:${line} (${within}) ${text}; Runtime and Lab Worker code crosses between promises ` +
  "and Effect only at a listed edge (effectEdges).";

describe("Runtime and Lab Worker Effect edge", () => {
  it("reports each crossing in every style of Effect code and outside it, in Runtime and Lab Worker code only", async () => {
    const owners = ["worker/runtime/probe.ts", "worker/lab/probe.ts", "worker/lab.ts"];

    for (const { code, text } of crossingForms) {
      const root = await temporaryRoot();

      for (const file of owners) await write(root, file, crossingProbe(code));
      await write(root, "worker/shared/probe.ts", crossingProbe(code));
      await write(root, "worker/lab/testing/probe.ts", crossingProbe(code));

      const expected = (file: string) => [
        ...styles.flatMap(({ style }, index) => [
          // The promise styles are crossings themselves, reported before the one inside them.
          ...(style === "Effect.promise" || style === "Effect.tryPromise"
            ? [
                crossingReport(
                  file,
                  styleLine(index),
                  "probes",
                  `turns a promise into Effect with ${style}`,
                ),
              ]
            : []),
          crossingReport(file, styleLine(index), "probes", text),
        ]),
        crossingReport(file, outsideLine, "outside", text),
      ];

      const violations = collectEffectEdgeViolations({ root, edges: [], freezes: [] });

      for (const file of owners)
        expect(
          violations.filter((violation) => violation.startsWith(`${file}:`)),
          `${code} in ${file}`,
        ).toEqual(expected(file));
      expect(violations, code).toHaveLength(owners.length * expected(owners[0] ?? "").length);
    }
  });

  it("reports a crossing however the file names Effect or its member", async () => {
    const root = await temporaryRoot();
    const file = "worker/providers/openaiRealtime/probe.ts";
    await write(
      root,
      file,
      [
        'import { Effect as E } from "effect";',
        'import * as Eff from "effect/Effect";',
        'import { runPromise as launch } from "effect/Effect";',
        'import { makeUnsafe } from "effect/Deferred";',
        "export const aliased = () => E.promise(async () => 1);",
        "export const namespaced = () => Eff.tryPromise(async () => 1);",
        "export const named = () => launch(E.void);",
        "export const destructured = () => { const { runSync } = E; return runSync(E.void); };",
        'export const element = () => E["runFork"](E.void);',
        "export const deferred = () => makeUnsafe<void>();",
      ].join("\n"),
    );

    expect(collectEffectEdgeViolations({ root, edges: [], freezes: [] })).toEqual([
      crossingReport(file, 3, "(module)", "launches Effect with Effect.runPromise"),
      crossingReport(file, 4, "(module)", "uses the escape hatch Deferred.makeUnsafe"),
      crossingReport(file, 5, "aliased", "turns a promise into Effect with Effect.promise"),
      crossingReport(file, 6, "namespaced", "turns a promise into Effect with Effect.tryPromise"),
      crossingReport(file, 8, "destructured", "launches Effect with Effect.runSync"),
      crossingReport(file, 9, "element", "launches Effect with Effect.runFork"),
    ]);
  });

  it("accepts the crossings a listed edge makes, in the module or the declaration it names", async () => {
    const root = await temporaryRoot();
    const file = "worker/providers/openaiRealtime/probe.ts";
    await write(
      root,
      file,
      [
        'import { Deferred, Effect } from "effect";',
        "export const adapter = () => Effect.promise(async () => 1);",
        "export const launch = () => Effect.runPromise(Effect.void);",
        "export const settle = () => Deferred.makeUnsafe();",
      ].join("\n"),
    );
    const edge = { file, reason: "A provider adapter." };

    expect(
      collectEffectEdgeViolations({
        root,
        edges: [{ ...edge, crossings: ["promise", "launch", "escape"] }],
        freezes: [],
      }),
    ).toEqual([]);
    expect(
      collectEffectEdgeViolations({
        root,
        edges: [
          { ...edge, within: "adapter", crossings: ["promise"] },
          { ...edge, within: "launch", crossings: ["launch"] },
        ],
        freezes: [],
      }),
    ).toEqual([crossingReport(file, 4, "settle", "uses the escape hatch Deferred.makeUnsafe")]);
    // An edge accepts only the kinds of crossing it lists.
    expect(
      collectEffectEdgeViolations({
        root,
        edges: [{ ...edge, crossings: ["promise", "escape"] }],
        freezes: [],
      }),
    ).toEqual([crossingReport(file, 3, "launch", "launches Effect with Effect.runPromise")]);
  });

  it("refuses a listed edge that no longer makes a crossing it lists", async () => {
    const root = await temporaryRoot();
    await write(
      root,
      "worker/runtime/edge.ts",
      'import { Effect } from "effect";\nexport const read = () => Effect.promise(async () => 1);',
    );

    expect(
      collectEffectEdgeViolations({
        root,
        edges: [
          { file: "worker/runtime/edge.ts", crossings: ["promise", "launch"], reason: "An edge." },
          { file: "worker/runtime/removed.ts", crossings: ["escape"], reason: "Gone." },
          {
            file: "worker/runtime/edge.ts",
            within: "write",
            crossings: ["promise"],
            reason: "Gone too.",
          },
        ],
        freezes: [],
      }),
    ).toEqual([
      "worker/runtime/edge.ts is listed for launch crossings but makes none; remove it from the list.",
      "worker/runtime/removed.ts is listed for escape crossings but makes none; remove it from the list.",
      "worker/runtime/edge.ts (write) is listed for promise crossings but makes none; remove it from the list.",
    ]);
  });
});

describe("findings frozen until their triage", () => {
  const file = "worker/lab/probe.ts";

  async function frozenRoot() {
    const root = await temporaryRoot();
    await write(
      root,
      file,
      [
        'import { Effect } from "effect";',
        "export const start = (now = Date.now) => [",
        "  Effect.promise(async () => now()),",
        "  Effect.tryPromise(async () => 1),",
        "  Effect.runPromise(Effect.void),",
        "];",
        "export const other = () => Effect.promise(async () => 1);",
      ].join("\n"),
    );

    return root;
  }

  const freezes = [
    { file, within: "start", finding: "clock", count: 1 },
    { file, within: "start", finding: "promise", count: 2 },
    { file, within: "start", finding: "launch", count: 1 },
  ] as const;

  it("accept exactly the frozen findings of a declaration, and nothing elsewhere", async () => {
    const root = await frozenRoot();

    expect(collectRuntimeClockViolations({ root, freezes })).toEqual([]);
    expect(collectEffectEdgeViolations({ root, edges: [], freezes })).toEqual([
      crossingReport(file, 7, "other", "turns a promise into Effect with Effect.promise"),
    ]);
  });

  it("fail when a declaration makes more findings than its count", async () => {
    const root = await frozenRoot();
    const fewer = [
      { file, within: "start", finding: "clock", count: 0 },
      { file, within: "start", finding: "promise", count: 1 },
    ] as const;

    expect(collectRuntimeClockViolations({ root, freezes: fewer })).toEqual([
      `${file}:2 (start) passes Date.now as a value; ${clockRule}`,
      `${file} (start) is frozen at 0 clock finding(s) but makes 1; the debt can only shrink.`,
    ]);
    expect(collectEffectEdgeViolations({ root, edges: [], freezes: fewer })).toEqual([
      crossingReport(file, 5, "start", "launches Effect with Effect.runPromise"),
      crossingReport(file, 7, "other", "turns a promise into Effect with Effect.promise"),
      crossingReport(file, 3, "start", "turns a promise into Effect with Effect.promise"),
      crossingReport(file, 4, "start", "turns a promise into Effect with Effect.tryPromise"),
      `${file} (start) is frozen at 1 promise finding(s) but makes 2; the debt can only shrink.`,
    ]);
  });

  it("fail when a declaration makes fewer findings than its count, or none", async () => {
    const root = await frozenRoot();
    const more = [
      { file, within: "start", finding: "clock", count: 2 },
      { file, within: "start", finding: "promise", count: 3 },
      { file, within: "start", finding: "launch", count: 1 },
      { file, within: "start", finding: "escape", count: 1 },
      { file: "worker/lab/removed.ts", within: "gone", finding: "launch", count: 1 },
    ] as const;

    expect(collectRuntimeClockViolations({ root, freezes: more })).toEqual([
      `${file} (start) is frozen at 2 clock finding(s) but makes 1; lower its count in ` +
        "effectFreezes, or remove it at 0.",
    ]);
    expect(collectEffectEdgeViolations({ root, edges: [], freezes: more })).toEqual([
      crossingReport(file, 7, "other", "turns a promise into Effect with Effect.promise"),
      `${file} (start) is frozen at 3 promise finding(s) but makes 2; lower its count in ` +
        "effectFreezes, or remove it at 0.",
      `${file} (start) is frozen at 1 escape finding(s) but makes 0; lower its count in ` +
        "effectFreezes, or remove it at 0.",
      "worker/lab/removed.ts (gone) is frozen at 1 launch finding(s) but makes 0; lower its " +
        "count in effectFreezes, or remove it at 0.",
    ]);
  });

  it("let a listed edge take precedence, so a freeze of what an edge allows is stale", async () => {
    const root = await frozenRoot();

    expect(
      collectEffectEdgeViolations({
        root,
        edges: [{ file, crossings: ["promise", "launch"], reason: "An edge." }],
        freezes: [{ file, within: "start", finding: "launch", count: 1 }],
      }),
    ).toEqual([
      `${file} (start) is frozen at 1 launch finding(s) but makes 0; lower its count in ` +
        "effectFreezes, or remove it at 0.",
    ]);
  });
});
