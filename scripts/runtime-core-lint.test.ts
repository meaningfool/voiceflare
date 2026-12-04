import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

const imports = "eslint(no-restricted-imports)";
const globals = "eslint(no-restricted-globals)";
const state = "runtime-core(no-module-mutable-state)";
const checkedRules = new Set([imports, globals, state]);

type FixtureLine = readonly [code: string, rules: readonly string[]];

/**
 * Fixture modules for the lint policy's fence around the core under `worker/interview/` and its
 * import rules (docs/plans/runtime-target-design.md#code-structure), linted with the repository's
 * `.oxlintrc.json`. Each line lists the checked rules it breaks; a line with none passes them all.
 *
 * The import rules are `no-restricted-imports` patterns, one override per piece. They fail open:
 * oxlint keeps only the last matching override's patterns for a file, and a `!` pattern that
 * matches an import exempts it from every pattern of that override, so an edit can silently stop
 * a rule from matching. These modules are the failure signal for that.
 */
const modules: readonly (readonly [path: string, lines: readonly FixtureLine[]])[] = [
  [
    "worker/interview/lifecycle/lifecycle.ts",
    [
      ['import { Effect } from "effect";', []],
      ['import { phases } from "./phases.ts";', []],
      ['import type { Callback } from "../../shared/runtimeControllerCallback.ts";', []],
      ['import { margin } from "../../shared/contracts/interviewLifecyclePolicy.ts";', []],
      // lifecycle/ imports nothing from capabilities/, executions/, tasks/ or designs/.
      ['import { automaticReply } from "../capabilities/automaticReply.ts";', [imports]],
      // The core does no I/O: not through host/, a driver, a package other than effect or Cloudflare.
      ['import { store } from "../host/store.ts";', [imports]],
      ['import { hangUpCall } from "../executions/realtime/driver.ts";', [imports]],
      ['import { Schema } from "effect/Schema";', [imports]],
      ['import { env } from "cloudflare:workers";', [imports]],
      // From outside, the core imports types from worker/shared/ and the lifecycle numbers only.
      ['import { withDeadline } from "../../shared/deadline.ts";', [imports]],
      ['import type { LabRun } from "../../lab/labRuns.ts";', [imports]],
      ['import { fakeClock } from "../run/clock.testing.ts";', [imports]],
      ["export let passes = 0;", [state]],
      ["export const now = () => Date.now();", [globals]],
      ["export const all = [Effect, phases, margin, automaticReply, store, hangUpCall];", []],
      ["export const more = [Schema, env, withDeadline, fakeClock];", []],
      ["export type Types = Callback | LabRun;", []],
    ],
  ],
  [
    "worker/interview/record/record.ts",
    [
      ['import { runTasks } from "../tasks/runner.ts";', [imports]],
      ["export const record = runTasks;", []],
    ],
  ],
  [
    "worker/interview/capabilities/automaticReply.ts",
    [
      ['import { pass } from "../run/pass.ts";', []],
      // capabilities/ imports neither designs nor executions, types included.
      ['import { design } from "../designs/api/design.ts";', [imports]],
      ['import type { Events } from "../executions/contract/events.ts";', [imports]],
      ["export const automaticReply = [pass, design];", []],
      ["export type Reply = Events;", []],
    ],
  ],
  [
    "worker/interview/tasks/runner.ts",
    [
      ['import type { Design } from "../designs/api/design.ts";', []],
      ['import { phases } from "../lifecycle/phases.ts";', [imports]],
      ['import { questions } from "../designs/questions/design.ts";', [imports]],
      ["export const runTasks = [phases, questions];", []],
      ["export type Task = Design;", []],
    ],
  ],
  [
    "worker/interview/run/pass.ts",
    [
      ['import { design } from "../designs/api/design.ts";', []],
      ['import { lifecycle } from "../lifecycle/lifecycle.ts";', []],
      ['import { carryOut } from "../executions/realtime/carryOut.ts";', []],
      // Only catalog.ts imports individual designs.
      ['import { goodbye } from "../designs/goodbye/design.ts";', [imports]],
      ["export const pass = [design, lifecycle, carryOut, goodbye];", []],
    ],
  ],
  [
    "worker/interview/catalog.ts",
    [
      ['import { original } from "./designs/original/design.ts";', []],
      ['import type { RuntimeStart } from "../shared/contracts/runtimeStart.ts";', []],
      ['import { decodeStart } from "../shared/contracts/runtimeStart.ts";', [imports]],
      ['import { hostLayer } from "./host/hostLayer.ts";', [imports]],
      ["export const catalog = [original, decodeStart, hostLayer];", []],
      ["export type Start = RuntimeStart;", []],
    ],
  ],
  [
    "worker/interview/designs/original/design.ts",
    [
      // A design imports only designs/api/ and capabilities/.
      ['import { proposal } from "../api/proposal.ts";', []],
      ['import { automaticReply } from "../../capabilities/automaticReply.ts";', []],
      ['import { goodbye } from "../goodbye/design.ts";', [imports]],
      ['import { realtimeExecution } from "../../executions/realtime/performer.ts";', [imports]],
      ['import { Effect } from "effect";', [imports]],
      ['import type { RuntimeStart } from "../../../shared/contracts/runtimeStart.ts";', [imports]],
      [
        "export const original = [proposal, automaticReply, goodbye, realtimeExecution, Effect];",
        [],
      ],
      ["export type Start = RuntimeStart;", []],
    ],
  ],
  [
    "worker/interview/designs/api/design.ts",
    [
      ['import { Effect } from "effect";', []],
      ['import { margin } from "../../../shared/contracts/interviewLifecyclePolicy.ts";', []],
      ['import { questions } from "../questions/design.ts";', [imports]],
      ['import { original } from "../../designs/original/design.ts";', [imports]],
      ["export const design = [Effect, margin, questions, original];", []],
    ],
  ],
  [
    "worker/interview/executions/realtime/carryOut.ts",
    [
      // An execution imports its contract and capabilities/; only its driver reaches providers.
      ['import type { Events } from "../contract/events.ts";', []],
      ['import { automaticReply } from "../../capabilities/automaticReply.ts";', []],
      ['import { translate } from "./translate.ts";', []],
      // Nor does it import another execution.
      ['import { otherState } from "../other/state.ts";', [imports]],
      ['import { phases } from "../../lifecycle/phases.ts";', [imports]],
      ['import { startRealtime } from "./driver.ts";', [imports]],
      ['import { connect } from "../../../providers/openaiRealtime/connection.ts";', [imports]],
      ["export const carryOut = [automaticReply, translate, otherState, phases];", []],
      ["export const more = [startRealtime, connect];", []],
      ["export type Carried = Events;", []],
    ],
  ],
  [
    "worker/interview/executions/realtime/driver.ts",
    [
      ['import { connect } from "../../../providers/openaiRealtime/connection.ts";', []],
      ['import { decodeStart } from "../../../shared/contracts/runtimeStart.ts";', []],
      ['import { carryOut } from "./carryOut.ts";', []],
      ['import { otherState } from "../other/state.ts";', [imports]],
      ['import { lab } from "../../../labWorker.ts";', [imports]],
      // The fence leaves the drivers their clock and module state.
      ["export let sockets = 0;", []],
      ["export const later = () => setTimeout(() => undefined, 1);", []],
      ["export const startRealtime = [connect, decodeStart, carryOut, otherState, lab];", []],
    ],
  ],
  [
    "worker/interview/host/store.ts",
    [
      ['import { lifecycle } from "../lifecycle/lifecycle.ts";', []],
      ['import { catalog } from "../catalog.ts";', []],
      ['import { deliver } from "../../runtimeHostDelivery.ts";', []],
      ['import { connect } from "../../providers/openaiRealtime/connection.ts";', []],
      ['import { controller } from "../../runtimeController.ts";', [imports]],
      ['import { questions } from "../designs/questions/design.ts";', [imports]],
      ['import { fakeDrivers } from "../executions/realtime/fakeDrivers.testing.ts";', [imports]],
      ["export let cache = 0;", []],
      ["export const store = [lifecycle, catalog, deliver, connect, controller, questions];", []],
      ["export const more = [fakeDrivers, Date.now()];", []],
    ],
  ],
  [
    "worker/interview/run/pass.test.ts",
    [
      // Tests may import any piece and keep state.
      ['import { store } from "../host/store.ts";', []],
      ['import { fakeClock } from "./clock.testing.ts";', []],
      ["export let calls = [store, fakeClock];", []],
    ],
  ],
  [
    "worker/runtime.local.ts",
    [
      // Outside, only the Runtime worker's entries import the folder, and only host/.
      ['import { hostLayer } from "./interview/host/hostLayer.ts";', []],
      ['import { pass } from "./interview/run/pass.ts";', [imports]],
      ["export const entry = [hostLayer, pass];", []],
    ],
  ],
  [
    "worker/runtimeHostDelivery.ts",
    [
      ['import type { HostRun } from "./interview/host/hostRun.ts";', [imports]],
      ["export type Delivery = HostRun;", []],
    ],
  ],
  [
    "worker/lab.ts",
    [
      ['import { hostLayer } from "./interview/host/hostLayer.ts";', [imports]],
      ["export const lab = hostLayer;", []],
    ],
  ],
  [
    "src/lab.ts",
    [['export const load = () => import("../worker/interview/run/pass.ts");', [imports]]],
  ],
  [
    "worker/runtime/testing/platformHost.ts",
    [
      ['import { pass } from "../../interview/run/pass.ts";', []],
      ["export const platformHost = pass;", []],
    ],
  ],
];

let directory = "";
let diagnostics = new Map<string, readonly string[]>();

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "voiceflare-runtime-core-lint-"));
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
        noEmit: true,
      },
      include: ["worker/**/*.ts", "src/**/*.ts"],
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
      [effectTsgo, "oxlint", "--format=unix", "worker", "src"],
      {
        cwd: directory,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60000,
      },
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

    if (!checkedRules.has(rule)) continue;
    const found = `${row} ${rule}`;
    const known = diagnostics.get(path) ?? [];

    // One import can match several patterns of a rule; a line counts each rule once.
    if (!known.includes(found)) diagnostics.set(path, [...known, found]);
  }
}, 120000);

afterAll(() => {
  if (directory !== "") rmSync(directory, { recursive: true, force: true });
});

describe("the lint policy's runtime core fence and import rules", () => {
  it.each(modules)("report exactly the expected rules in %s", (path, lines) => {
    const expected = lines.flatMap(([, rules], index) =>
      rules.map((rule) => `${index + 1} ${rule}`),
    );

    expect((diagnostics.get(path) ?? []).toSorted()).toEqual(expected.toSorted());
  });
});
