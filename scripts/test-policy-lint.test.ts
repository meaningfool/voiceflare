import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

const imports = "eslint(no-restricted-imports)";
const doubles = "landmines(no-test-doubles)";
const sleep = "landmines(no-fixed-sleep)";
const conditional = "landmines(no-conditional-expect)";
const poll = "landmines(no-unsignaled-poll)";
const masking = "landmines(no-flake-masking)";
const focused = "vitest(no-focused-tests)";
const disabled = "vitest(no-disabled-tests)";
const noAssertion = "vitest(expect-expect)";
const unawaited = "vitest(valid-expect)";
const title = "vitest(valid-title)";
const inline = "test-policy(no-inline-bundle-source)";
const cast = "test-policy(no-platform-binding-cast)";
const weak = "test-policy(no-weak-negative-assertion)";
const pathname = "test-policy(no-url-pathname-path)";
const retries = "test-policy(no-test-retries)";

/** The rules the test policy adds: Vitest's, landmines', its own and the import quarantine. */
const checked = /^(?:vitest|landmines|test-policy)\(|^eslint\(no-restricted-imports\)$/u;

type FixtureLine = readonly [code: string, rules: readonly string[]];

/**
 * Fixture modules for the lint policy's test rules (docs/operations/verification.md), linted with
 * the repository's `.oxlintrc.json`. Each line lists the checked rules it breaks; a line with none
 * passes them all. Some modules sit at the path of a formerly frozen file or quarantined module, to
 * show that a ratchet or a quarantine burned to 0 leaves its file no allowance.
 */
const modules: readonly (readonly [path: string, lines: readonly FixtureLine[]])[] = [
  [
    // A unit test.
    "worker/sample.test.ts",
    [
      ['import { describe, expect, it, vi } from "vitest";', []],
      ['import { strict } from "node:assert";', [imports]],
      ['import assert from "node:assert/strict";', [imports]],
      ['import { runtimeRoutes } from "./runtime/testing/runtimeRoutes.ts";', [imports]],
      ['import { localRuntimeHarness } from "./runtime/testing/localRuntime.ts";', [imports]],
      ['import { labRuntimeBinding } from "./runtime/testing/labRuntimeBinding.ts";', [imports]],
      ['import { binding } from "./runtime/testing/runtimeWorkerBinding.ts";', [imports]],
      ['import { sample } from "./runtime/testing/providerLedSamples.ts";', []],
      ['import { testRuntimeEntrypoint } from "./runtime/testing/runtimeEntrypoint.ts";', []],
      ['vi.mock("./lab/labRuns.ts");', [doubles]],
      ['describe("sample", () => {', []],
      ['  it.only("is focused", () => expect(sample).toBeDefined());', [focused]],
      ['  it.skip("is skipped", () => expect(sample).toBeDefined());', [disabled]],
      ['  it("asserts nothing", () => void [strict, runtimeRoutes]);', [noAssertion]],
      [
        '  it("branches", () => { expect(1).toBe(1); if (assert) expect(binding).toBeDefined(); });',
        [conditional],
      ],
      ['  it("retries", { retry: 2 }, () => expect(labRuntimeBinding).toBeDefined());', [masking]],
      ['  it("waits longer", { timeout: 60_000 }, () => expect(1).toBe(1));', [masking]],
      [
        '  it("sleeps", async () => { await new Promise((go) => setTimeout(go, 10)); expect(1).toBe(1); });',
        [sleep],
      ],
      [
        '  it("polls a spy", async () => { const seen: unknown[] = []; const spy = vi.spyOn(seen, "push"); await expect.poll(() => spy.mock.calls.length).toBe(0); });',
        [poll],
      ],
      ['  it("is weak", () => expect([localRuntimeHarness]).not.toEqual([]));', [weak]],
      [
        '  it("is weak on a chain", () => { const run: { phase?: string } | undefined = undefined; expect(run?.phase).not.toBe("live"); });',
        [weak],
      ],
      ['  it("is exact", () => expect([testRuntimeEntrypoint]).toHaveLength(1));', []],
      [
        '  it("is unawaited", () => { expect(Promise.resolve(1)).resolves.toBe(1); });',
        [unawaited],
      ],
      ['  it("names its failure", () => expect(1, "one").toBe(1));', []],
      // A title cites no identifier of the retired EventPulse design, first or after another
      // citation; a Cloudflare D1 or R2, a pass stage, an issue or an invariant is no such one.
      ['  it("D19 · Realtime · cites a retired design", () => expect(1).toBe(1));', [title]],
      ['  it("S1 · X8 · Realtime · cites one after a stage", () => expect(1).toBe(1));', [title]],
      ['  it("#76 · R12 · E2 · cites them after an issue", () => expect(1).toBe(1));', [title]],
      ['  it("keeps Lab D1 · and an R2 bucket", () => expect(1).toBe(1));', []],
      [
        '  it("S4 · Realtime · #76 · Invariant 4 · cites what lives", () => expect(1).toBe(1));',
        [],
      ],
      ["});", []],
    ],
  ],
  [
    "src/apps/lab/sample.test.tsx",
    [
      ['import { expect, it } from "vitest";', []],
      ['it.only("is focused", () => expect(1).toBe(1));', [focused]],
    ],
  ],
  [
    // A platform test: real processes may poll and take long, never retry, never sleep.
    "worker/sample.platform.test.ts",
    [
      ['import { build } from "esbuild";', []],
      ['import { expect, it, vi } from "vitest";', []],
      [
        'it("bundles inline code", async () => { await build({ stdin: { contents: "export {};", resolveDir: "." }, write: false }); expect(1).toBe(1); });',
        [inline],
      ],
      [
        'it("bundles a module", async () => { await build({ entryPoints: ["./entry.ts"], write: false }); expect(1).toBe(1); });',
        [],
      ],
      [
        'it("polls a spy", async () => { const seen: unknown[] = []; const spy = vi.spyOn(seen, "push"); await expect.poll(() => spy.mock.calls.length).toBe(0); });',
        [],
      ],
      ['it("waits longer", { timeout: 60_000 }, () => expect(1).toBe(1));', []],
      ['it("retries", { retry: 2 }, () => expect(1).toBe(1));', [retries]],
      [
        'it("sleeps", async () => { await new Promise((go) => setTimeout(go, 10)); expect(1).toBe(1); });',
        [sleep],
      ],
    ],
  ],
  [
    "worker/runtime-core/host/fakeState.test.ts",
    [
      ['import { expect, it } from "vitest";', []],
      ["const state = { waitUntil: () => undefined } as DurableObjectState;", [cast]],
      ["const database = {} as unknown as D1Database;", [cast]],
      ["const statement = <D1PreparedStatement>{};", [cast]],
      ["const typed: DurableObjectState | undefined = undefined;", []],
      ['it("holds them", () => expect([state, database, statement, typed]).toHaveLength(4));', []],
    ],
  ],
  [
    "tests/voice/sample.test.ts",
    [
      ['import { expect, it } from "vitest";', []],
      [
        'it("finds a failure", () => { const failures = ["late"]; expect(failures).not.toEqual([]); });',
        [weak],
      ],
      [
        'it("finds a field", () => { const found = { a: 1 }; expect(found).not.toStrictEqual({}); });',
        [weak],
      ],
      [
        'it("finds a turn", () => { const turns = [1]; expect(turns).not.toHaveLength(0); });',
        [weak],
      ],
      [
        'it("is not live", () => { const run: { phase?: string } | undefined = { phase: "ended" }; expect(run?.phase !== "live").toBe(true); });',
        [weak],
      ],
      [
        'it("ended", () => { const run = { phase: "ended" }; expect(run.phase).not.toBe("live"); });',
        [],
      ],
      ['it("is not zero", () => expect(1).not.toEqual(0));', []],
      ['it("waits longer", { timeout: 60_000 }, () => expect(1).toBe(1));', []],
    ],
  ],
  [
    // A unit test of the stack's modules, beside its harness tests.
    "stack/sample.test.ts",
    [
      ['import { expect, it } from "vitest";', []],
      ['it("waits longer", { timeout: 60_000 }, () => expect(1).toBe(1));', [masking]],
    ],
  ],
  [
    // A harness test of the stack: it may wait longer, never retry.
    "stack/sample.harness.test.ts",
    [
      ['import { expect, it } from "vitest";', []],
      ['it("waits longer", { timeout: 60_000 }, () => expect(1).toBe(1));', []],
      ['it("retries", { retry: 1 }, () => expect(1).toBe(1));', [retries]],
    ],
  ],
  [
    "tests/sample/playwright.config.ts",
    [
      ['import { defineConfig } from "@playwright/test";', []],
      ["export default defineConfig({ retries: 2, timeout: 90_000 });", [retries]],
      ["export const once = { retries: 0 };", []],
      ["export const read = ({ retries }: { retries: number }) => retries;", []],
    ],
  ],
  [
    // Outside test code: file URLs, and retries of production work.
    "stack/sample.ts",
    [
      ['import { fileURLToPath } from "node:url";', []],
      ['export const above = new URL("..", import.meta.url).pathname;', [pathname]],
      ["export const here = new URL(import.meta.url).pathname;", [pathname]],
      ['export const path = fileURLToPath(new URL("..", import.meta.url));', []],
      ["export const route = (request: Request) => new URL(request.url).pathname;", []],
      ["export const policy = { retry: { times: 3 } };", []],
    ],
  ],
  [
    // A ratchet burned to 0 has no allowance left: a raised timeout in its former file fails.
    "worker/runtime-core/run/histories.test.ts",
    [
      ['import { expect, it } from "vitest";', []],
      // The property-based oracle's tests are fenced as its helpers are (below).
      ['import { state } from "../executions/realtime/state.ts";', [imports]],
      ['it("waits longer", { timeout: 60_000 }, () => expect(1).toBe(1));', [masking]],
    ],
  ],
  [
    // The same for a conditional assertion: the file that kept the most no longer keeps one.
    "worker/providers/openaiRealtime/sidebandAcquisition.test.ts",
    [
      ['import { expect, it } from "vitest";', []],
      [
        'it("branches", () => { expect(1).toBe(1); if (Math.random() > 0) expect(0).toBe(0); });',
        [conditional],
      ],
    ],
  ],
  [
    // And for a poll: its last count burned, a poll on a spy in its former file fails.
    "src/browser/conversationSession.test.ts",
    [
      ['import { expect, it, vi } from "vitest";', []],
      [
        'it("polls", async () => { const spy = vi.fn(); await vi.waitFor(() => expect(spy).toHaveBeenCalled()); });',
        [poll],
      ],
    ],
  ],
  [
    // And for a weak negative assertion: its last freeze burned, one in its former file fails.
    "stack/system.harness.test.ts",
    [
      ['import { expect, it } from "vitest";', []],
      [
        'it("is not live", () => { const run: { phase?: string } | undefined = undefined; expect(run?.phase).not.toBe("live"); });',
        [weak],
      ],
    ],
  ],
  [
    // The property-based oracle reads no execution internal: only the execution contract, an
    // execution's raw and command messages, its performer and test helpers. The test code bans
    // stay. Its modules live in its own folder: an execution's world, as Realtime's here, ...
    "worker/runtime-core/run/histories/realtime.testing.ts",
    [
      ['import type { Interruption } from "../../executions/contract/interruption.ts";', []],
      ['import type { RealtimeRaw } from "../../executions/realtime/messages.ts";', []],
      ['import { realtimePerformer } from "../../executions/realtime/performer.ts";', []],
      ['import { recorded } from "../../executions/realtime/fakeDrivers.testing.ts";', []],
      ['import { fakeOpenAi } from "../realtime.testing.ts";', []],
      ['import { record } from "./runner.testing.ts";', []],
      ['import { translate } from "../../executions/realtime/translate.ts";', [imports]],
      ['import { carryOut } from "../../executions/realtime/carryOut.ts";', [imports]],
      ['import type { RealtimeState } from "../../executions/realtime/state.ts";', [imports]],
      ['import { closingOf } from "../../executions/realtime/closing.ts";', [imports]],
      ['import { procedures } from "../../executions/realtime/procedures.ts";', [imports]],
      ['import { handleOf } from "../../executions/realtime/handle.ts";', [imports]],
      ['import { driver } from "../../executions/realtime/driver.ts";', [imports]],
      ['import { decode } from "../../executions/realtime/driverMessages.ts";', [imports]],
      ['import assert from "node:assert/strict";', [imports]],
      ['import { runtimeRoutes } from "../../../runtime/testing/runtimeRoutes.ts";', [imports]],
    ],
  ],
  [
    // ... the shared runner ...
    "worker/runtime-core/run/histories/runner.testing.ts",
    [
      ['import type { Simulation } from "../simulation.testing.ts";', []],
      ['import type { Execution } from "../../executions/contract/performer.ts";', []],
      ['import { carryOut } from "../../executions/realtime/carryOut.ts";', [imports]],
      ['import assert from "node:assert/strict";', [imports]],
    ],
  ],
  [
    // ... and the invariants every execution keeps.
    "worker/runtime-core/run/histories/coreInvariants.testing.ts",
    [
      ['import { active } from "./runner.testing.ts";', []],
      ['import type { RealtimeState } from "../../executions/realtime/state.ts";', [imports]],
      ['import { runtimeRoutes } from "../../../runtime/testing/runtimeRoutes.ts";', [imports]],
    ],
  ],
  [
    "worker/runtime-core/run/histories.typecheck.ts",
    [
      ['import type { RealtimeCoverage } from "./histories/realtime.testing.ts";', []],
      ['import type { Procedure } from "../executions/realtime/procedures.ts";', [imports]],
    ],
  ],
  [
    // The same for the world of an execution Milestone 2 adds.
    "worker/runtime-core/run/histories/cascade.testing.ts",
    [
      ['import type { CascadeCommand } from "../../executions/cascade/messages.ts";', []],
      ['import { translate } from "../../executions/cascade/translate.ts";', [imports]],
    ],
  ],
  [
    // A focused unit test of an execution may read its internals.
    "worker/runtime-core/executions/realtime/sample.test.ts",
    [
      ['import { expect, it } from "vitest";', []],
      ['import { translate } from "./translate.ts";', []],
      ['import type { RealtimeState } from "./state.ts";', []],
      ['it("reads internals", () => expect(translate).toBeDefined());', []],
    ],
  ],
  [
    // A module once frozen for node:assert keeps neither it nor the retired routes: no module is
    // frozen for node:assert any more.
    "worker/runtime-core/run/pass.test.ts",
    [
      ['import assert from "node:assert/strict";', [imports]],
      ['import { runtimeRoutes } from "../../runtime/testing/runtimeRoutes.ts";', [imports]],
      ['import { expect, it } from "vitest";', []],
      ['it("asserts", () => { assert.ok(runtimeRoutes); expect(1).toBe(1); });', []],
    ],
  ],
  [
    // A module once frozen for the retired routes keeps neither them nor node:assert: no module
    // is frozen for them any more.
    "worker/localStageSecrets.test.ts",
    [
      ['import assert from "node:assert/strict";', [imports]],
      ['import { localRuntimeHarness } from "./runtime/testing/localRuntime.ts";', [imports]],
      ['import { expect, it } from "vitest";', []],
      ['it("asserts", () => { assert.ok(localRuntimeHarness); expect(1).toBe(1); });', []],
    ],
  ],
];

let directory = "";
let diagnostics = new Map<string, readonly string[]>();

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "voiceflare-test-policy-lint-"));
  copyFileSync(join(root, ".oxlintrc.json"), join(directory, ".oxlintrc.json"));
  symlinkSync(join(root, "node_modules"), join(directory, "node_modules"), "dir");
  symlinkSync(join(root, "tools"), join(directory, "tools"), "dir");
  writeFileSync(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "ESNext",
        module: "ESNext",
        moduleResolution: "Bundler",
        allowImportingTsExtensions: true,
        jsx: "react-jsx",
        noEmit: true,
      },
      include: ["worker/**/*.ts", "src/**/*.tsx", "stack/**/*.ts", "tests/**/*.ts"],
    }),
  );

  for (const [path, lines] of modules) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), `${lines.map(([code]) => code).join("\n")}\n`);
  }

  // Stock oxlint cannot read the policy's effecttsgo plugin; effect-tsgo runs the installed oxlint.
  const effectTsgo = join(root, "node_modules/@effect/tsgo/dist/effect-tsgo.cjs");

  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [effectTsgo, "oxlint", "--format=unix", "worker", "src", "stack", "tests"],
      { cwd: directory, stdio: ["ignore", "pipe", "pipe"], timeout: 60000 },
    );

    let text = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
    child.on("error", reject);
    child.on("close", () => resolve(text));
  });

  diagnostics = new Map();

  for (const line of output.split("\n")) {
    const match = /^(\S+):(\d+):\d+: .* \[(?:Error|Warning)\/(\S+\(\S+\))\]$/u.exec(line);

    if (match === null) continue;
    const [, path = "", row = "", rule = ""] = match;

    if (!checked.test(rule)) continue;
    const found = `${row} ${rule}`;
    const known = diagnostics.get(path) ?? [];

    // A line counts each rule once: a ratchet that fails reports each of its file's hits.
    if (!known.includes(found)) diagnostics.set(path, [...known, found]);
  }
}, 120000);

afterAll(() => {
  if (directory !== "") rmSync(directory, { recursive: true, force: true });
});

describe("the lint policy's test rules", () => {
  it.each(modules)("report exactly the expected rules in %s", (path, lines) => {
    const expected = lines.flatMap(([, rules], index) =>
      rules.map((rule) => `${index + 1} ${rule}`),
    );

    expect((diagnostics.get(path) ?? []).toSorted()).toEqual(expected.toSorted());
  });
});
