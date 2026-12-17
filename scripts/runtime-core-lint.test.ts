import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isVendored } from "./vendoring-lock.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

const imports = "eslint(no-restricted-imports)";
const globals = "eslint(no-restricted-globals)";
const properties = "eslint(no-restricted-properties)";
const state = "runtime-core(no-module-mutable-state)";
const edges = "runtime-core(edge-imports)";
const checkedRules = new Set([imports, globals, properties, state, edges]);

type FixtureLine = readonly [code: string, rules: readonly string[]];

/**
 * The properties the fence refuses in the core: its random source, and each way Effect would run,
 * fork, wait or take a promise there.
 */
const fencedProperties = [
  "Math.random",
  ...[
    "runCallback",
    "runCallbackWith",
    "runFork",
    "runForkWith",
    "runPromise",
    "runPromiseExit",
    "runPromiseExitWith",
    "runPromiseWith",
    "runSync",
    "runSyncExit",
    "runSyncExitWith",
    "runSyncWith",
    "forkChild",
    "forkDetach",
    "forkIn",
    "forkScoped",
    "sleep",
    "promise",
    "tryPromise",
  ].map((property) => `Effect.${property}`),
] as const;

/** One line per fenced property, each read into an export of its own. */
const fencedPropertyLines = (rules: readonly string[]): readonly FixtureLine[] => [
  ['import { Effect } from "effect";', []],
  ...fencedProperties.map((property, index): FixtureLine => [
    `export const read${String(index)} = ${property};`,
    rules,
  ]),
];

/**
 * Fixture modules for the lint policy's fence around the core under `worker/runtime-core/`, its
 * import rules and the ban on importing test code outside it (docs/operations/verification.md),
 * linted with the repository's `.oxlintrc.json`.
 * Each line lists the checked rules it breaks; a line with none passes them all.
 *
 * The import rules are `no-restricted-imports` patterns, one override per piece, and, for what
 * `host/` and the execution drivers import from outside the core, the `runtime-core/edge-imports`
 * rule. The patterns fail open: oxlint keeps only the last matching override's patterns for a
 * file, and a `!` pattern that matches an import exempts it from every pattern of that override,
 * so an edit can silently stop a rule from matching. These modules are the failure signal for that.
 *
 * Each module an application vendors (`scripts/vendoring-lock.ts`) is linted a second time,
 * mirrored under `vendor/voiceflare/`, where every fence must report exactly the same.
 */
const modules: readonly (readonly [path: string, lines: readonly FixtureLine[]])[] = [
  [
    "worker/runtime-core/lifecycle/lifecycle.ts",
    [
      ['import { Effect } from "effect";', []],
      ['import { phases } from "./phases.ts";', []],
      ['import type { Callback } from "../../shared/runtimeControllerCallback.ts";', []],
      ['import { margin } from "../../shared/contracts/runtimeLifecyclePolicy.ts";', []],
      // lifecycle/ imports nothing from executions/ or designs/.
      ['import { providerLed } from "../designs/providerLed/design.ts";', [imports]],
      // The core does no I/O: not through host/, a driver, a package other than effect or Cloudflare.
      ['import { store } from "../host/store.ts";', [imports]],
      ['import { hangUpCall } from "../executions/realtime/driver.ts";', [imports]],
      ['import { Schema } from "effect/Schema";', [imports]],
      ['import { env } from "cloudflare:workers";', [imports]],
      // From outside, the core imports types from worker/shared/ and the lifecycle numbers only.
      ['import { withDeadline } from "../../shared/deadline.ts";', [imports]],
      ['import type { LabRun } from "../../lab/labRuns.ts";', [imports]],
      // Nor the media session, whose sockets are I/O: only host/ and the drivers reach it.
      ['import type { AttachmentSocket } from "../../media/mediaSession.ts";', [imports]],
      ['import { fakeClock } from "../run/clock.testing.ts";', [imports]],
      ["export let passes = 0;", [state]],
      ["export const now = () => Date.now();", [globals]],
      ["export const all = [Effect, phases, margin, providerLed, store, hangUpCall];", []],
      ["export const more = [Schema, env, withDeadline, fakeClock];", []],
      ["export type Types = Callback | LabRun | AttachmentSocket;", []],
    ],
  ],
  [
    "worker/runtime-core/record/record.ts",
    [
      ['import { carryOut } from "../executions/realtime/carryOut.ts";', [imports]],
      ["export const record = carryOut;", []],
    ],
  ],
  [
    "worker/runtime-core/run/pass.ts",
    [
      ['import { design } from "../designs/api/design.ts";', []],
      ['import { lifecycle } from "../lifecycle/lifecycle.ts";', []],
      ['import { carryOut } from "../executions/realtime/carryOut.ts";', []],
      // Only catalog.ts imports individual designs.
      ['import { otherDesign } from "../designs/other/design.ts";', [imports]],
      ['import { mediaSession } from "../../media/mediaSession.ts";', [imports]],
      ["export const pass = [design, lifecycle, carryOut, otherDesign, mediaSession];", []],
    ],
  ],
  [
    "worker/runtime-core/catalog.ts",
    [
      ['import { providerLed } from "./designs/providerLed/design.ts";', []],
      ['import type { RuntimeStart } from "../shared/contracts/runtimeStart.ts";', []],
      ['import { decodeStart } from "../shared/contracts/runtimeStart.ts";', [imports]],
      ['import { hostLayer } from "./host/hostLayer.ts";', [imports]],
      ['import { mediaSession } from "../media/mediaSession.ts";', [imports]],
      ["export const catalog = [providerLed, decodeStart, hostLayer, mediaSession];", []],
      ["export type Start = RuntimeStart;", []],
    ],
  ],
  [
    "worker/runtime-core/designs/providerLed/design.ts",
    [
      // A design imports only designs/api/.
      ['import { proposal } from "../api/proposal.ts";', []],
      ['import { otherDesign } from "../other/design.ts";', [imports]],
      ['import { realtimeExecution } from "../../executions/realtime/performer.ts";', [imports]],
      ['import { Effect } from "effect";', [imports]],
      ['import type { RuntimeStart } from "../../../shared/contracts/runtimeStart.ts";', [imports]],
      ['import { mediaSession } from "../../../media/mediaSession.ts";', [imports]],
      [
        "export const providerLed = [proposal, otherDesign, realtimeExecution, Effect, mediaSession];",
        [],
      ],
      ["export type Start = RuntimeStart;", []],
    ],
  ],
  [
    "worker/runtime-core/designs/api/design.ts",
    [
      ['import { Effect } from "effect";', []],
      ['import { margin } from "../../../shared/contracts/runtimeLifecyclePolicy.ts";', []],
      ['import { otherDesign } from "../other/design.ts";', [imports]],
      ['import { providerLed } from "../../designs/providerLed/design.ts";', [imports]],
      ["export const design = [Effect, margin, otherDesign, providerLed];", []],
    ],
  ],
  [
    "worker/runtime-core/executions/realtime/carryOut.ts",
    [
      // An execution imports only its contract; only its driver reaches providers.
      ['import type { Events } from "../contract/events.ts";', []],
      ['import { translate } from "./translate.ts";', []],
      // Nor does it import another execution.
      ['import { otherState } from "../other/state.ts";', [imports]],
      ['import { phases } from "../../lifecycle/phases.ts";', [imports]],
      ['import { startRealtime } from "./driver.ts";', [imports]],
      ['import { connect } from "../../../providers/openaiRealtime/connection.ts";', [imports]],
      // Nor its part of the host: host/ imports executions/, never the other way.
      ['import { hostedRealtimeOn } from "../../host/executions/realtime.ts";', [imports]],
      // Nor the media session: only its driver reaches the page's media.
      ['import { mediaSession } from "../../../media/mediaSession.ts";', [imports]],
      ["export const carryOut = [translate, otherState, phases];", []],
      ["export const more = [startRealtime, connect, hostedRealtimeOn, mediaSession];", []],
      ["export type Carried = Events;", []],
    ],
  ],
  [
    "worker/runtime-core/executions/realtime/driver.ts",
    [
      ['import { connect } from "../../../providers/openaiRealtime/connection.ts";', []],
      ['import { decodeStart } from "../../../shared/contracts/runtimeStart.ts";', []],
      ['import { carryOut } from "./carryOut.ts";', []],
      ['import { otherState } from "../other/state.ts";', [imports]],
      // From outside the core, the I/O edges import only what edge-imports lists.
      ['import { lab } from "../../../labWorker.ts";', [edges]],
      ['import { deliver } from "../../../runtime/runtimeDelivery.ts";', []],
      ['import { outcomes } from "../../../runtime/providerOutcomes.ts";', [edges]],
      // Nor their test code.
      ['import { held } from "../../../providers/openaiRealtime/testing/heldClock.ts";', [imports]],
      ['import { testD1 } from "../../../shared/testing/d1.ts";', [imports]],
      // A driver reaches the page's media through the media session, never its test code.
      ['import { mediaSession } from "../../../media/mediaSession.ts";', []],
      ['import { page } from "../../../media/mediaSession.test.ts";', [imports]],
      ['import { socket } from "../../../media/testing/socket.ts";', [imports]],
      // The fence leaves the drivers their clock and module state.
      ["export let sockets = 0;", []],
      ["export const later = () => setTimeout(() => undefined, 1);", []],
      ["export const startRealtime = [connect, decodeStart, carryOut, otherState, lab];", []],
      ["export const delivered = [deliver, outcomes];", []],
      ["export const tested = [held, testD1, mediaSession, page, socket];", []],
    ],
  ],
  [
    "worker/runtime-core/host/store.ts",
    [
      ['import { lifecycle } from "../lifecycle/lifecycle.ts";', []],
      ['import { catalog } from "../catalog.ts";', []],
      ['import { deliver } from "../../runtimeHostDelivery.ts";', []],
      ['import { connect } from "../../providers/openaiRealtime/connection.ts";', []],
      ['import { controller } from "../../runtimeController.ts";', [edges]],
      // Climbing out of the core and back in counts as leaving it.
      ['import { phases } from "../../runtime-core/lifecycle/phases.ts";', [edges]],
      ['import { stages } from "../../../stack/stages.ts";', [edges]],
      // Re-exports and dynamic imports alike.
      ['export { controller as reexported } from "../../runtimeController.ts";', [edges]],
      ['export * from "../../labWorker.ts";', [edges]],
      ['export const loadLab = () => import("../../labWorker.ts");', [edges]],
      ['import { otherDesign } from "../designs/other/design.ts";', [imports]],
      ['import { fakeDrivers } from "../executions/realtime/fakeDrivers.testing.ts";', [imports]],
      ['import type { AttachmentSocket } from "../../media/mediaSession.ts";', []],
      ['import { page } from "../../media/testing/page.ts";', [imports]],
      ["export type Socket = AttachmentSocket;", []],
      ["export let cache = 0;", []],
      ["export const store = [lifecycle, catalog, deliver, connect, controller, otherDesign];", []],
      ["export const more = [fakeDrivers, Date.now(), page, phases, stages];", []],
    ],
  ],
  [
    // An execution's part of the host, one folder down, keeps host/'s rules.
    "worker/runtime-core/host/executions/realtime.ts",
    [
      ['import { store } from "../store.ts";', []],
      ['import { realtimeGate } from "./realtimeGate.ts";', []],
      ['import { lifecycle } from "../../lifecycle/lifecycle.ts";', []],
      ['import { hangUpCall } from "../../executions/realtime/driver.ts";', []],
      ['import { design } from "../../designs/api/design.ts";', []],
      ['import { deliver } from "../../../runtimeHostDelivery.ts";', []],
      ['import { connect } from "../../../providers/openaiRealtime/connection.ts";', []],
      ['import { decodeStart } from "../../../shared/contracts/runtimeStart.ts";', []],
      ['import { mediaSession } from "../../../media/mediaSession.ts";', []],
      ['import { page } from "../../../media/mediaSession.testing.ts";', [imports]],
      ['import { controller } from "../../../runtimeController.ts";', [edges]],
      ['import { otherDesign } from "../../designs/other/design.ts";', [imports]],
      ['import { held } from "../../../providers/openaiRealtime/testing/heldClock.ts";', [imports]],
      [
        'import { fakeDrivers } from "../../executions/realtime/fakeDrivers.testing.ts";',
        [imports],
      ],
      ["export let calls = 0;", []],
      [
        "export const realtime = [store, realtimeGate, lifecycle, hangUpCall, design, deliver];",
        [],
      ],
      [
        "export const more = [connect, decodeStart, controller, otherDesign, held, fakeDrivers];",
        [],
      ],
      ["export const media = [mediaSession, page];", []],
      ["export const now = () => Date.now();", []],
    ],
  ],
  [
    "worker/runtime-core/run/pass.test.ts",
    [
      // Tests may import any piece and keep state.
      ['import { store } from "../host/store.ts";', []],
      ['import { fakeClock } from "./clock.testing.ts";', []],
      ["export let calls = [store, fakeClock];", []],
    ],
  ],
  // The core has no random source and runs no Effect, wait or promise: each fenced property fails
  // there, and passes in host/, the execution drivers, the core's tests and outside the core.
  ["worker/runtime-core/lifecycle/effects.ts", fencedPropertyLines([properties])],
  ["worker/runtime-core/host/effects.ts", fencedPropertyLines([])],
  ["worker/runtime-core/host/executions/realtimeEffects.ts", fencedPropertyLines([])],
  ["worker/runtime-core/executions/realtime/driverEffects.ts", fencedPropertyLines([])],
  ["worker/runtime-core/run/effects.test.ts", fencedPropertyLines([])],
  ["worker/lab/labEffects.ts", fencedPropertyLines([])],
  [
    "worker/runtime.local.ts",
    [
      // Outside, only the Runtime worker's entries import the folder, and only host/.
      ['import { hostLayer } from "./runtime-core/host/hostLayer.ts";', []],
      ['import { pass } from "./runtime-core/run/pass.ts";', [imports]],
      // Nor test code, the Realtime stand-in included.
      ['import { fakeHost } from "./runtime-core/host/fakeHost.testing.ts";', [imports]],
      ['import { standIn } from "./providers/openaiRealtime/testing/standInDriver.ts";', [imports]],
      ["export const entry = [hostLayer, pass, fakeHost, standIn];", []],
    ],
  ],
  [
    // The standalone host is one of those entries, and an application vendors it.
    "worker/runtimeHost.ts",
    [
      ['import { hostLayer } from "./runtime-core/host/hostLayer.ts";', []],
      ['import { lifecycle } from "./runtime-core/lifecycle/lifecycle.ts";', [imports]],
      ['import { fakeHost } from "./runtime-core/host/fakeHost.testing.ts";', [imports]],
      ["export const host = [hostLayer, lifecycle, fakeHost];", []],
    ],
  ],
  [
    // The media session imports the wire's contracts, and neither the core nor test code.
    "worker/media/mediaSession.ts",
    [
      ['import { readPageControl } from "../shared/contracts/wsMedia.ts";', []],
      ['import type { HostRun } from "../runtime-core/host/hostRun.ts";', [imports]],
      ['import { page } from "./testing/page.ts";', [imports]],
      ["export const media = [readPageControl, page];", []],
      ["export type Run = HostRun;", []],
    ],
  ],
  [
    "worker/runtimeHostDelivery.ts",
    [
      ['import type { HostRun } from "./runtime-core/host/hostRun.ts";', [imports]],
      ["export type Delivery = HostRun;", []],
    ],
  ],
  [
    "worker/lab.ts",
    [
      ['import { hostLayer } from "./runtime-core/host/hostLayer.ts";', [imports]],
      ["export const lab = hostLayer;", []],
    ],
  ],
  [
    "src/lab.ts",
    [['export const load = () => import("../worker/runtime-core/run/pass.ts");', [imports]]],
  ],
  [
    "worker/runtime/testing/platformHost.ts",
    [
      ['import { pass } from "../../runtime-core/run/pass.ts";', []],
      ["export const platformHost = pass;", []],
    ],
  ],
  // No module outside test code imports test code: test and spec files, `*.testing.*` helpers,
  // `testing/` folders and the test folders, such as src/test/.
  [
    "worker/runtime-core/host/clock.ts",
    [
      ['import { connect } from "../../providers/openaiRealtime/connection.ts";', []],
      ['import { held } from "../../providers/openaiRealtime/testing/heldClock.ts";', [imports]],
      ['import { probe } from "../../providers/openaiRealtime/connection.test.ts";', [imports]],
      ['import { testD1 } from "../../shared/testing/d1.ts";', [imports]],
      ["export const clock = [connect, held, probe, testD1];", []],
    ],
  ],
  [
    "worker/lab/labApi.ts",
    [
      ['import { labRuns } from "./labRuns.ts";', []],
      ['import type { MakeOptions } from "@alchemy.run/test/Vitest";', []],
      ['import { testLabSql } from "./testing/labDatabase.ts";', [imports]],
      ['import { sample } from "../runtime/testing/providerLedSamples.ts";', [imports]],
      ['import { stored } from "./labRuns.test.ts";', [imports]],
      ['import { world } from "../runtime-core/run/histories/runner.testing.ts";', [imports]],
      ['import { contract } from "../typecheck-contracts/runtime.typecheck.ts";', [imports]],
      ["export const labApi = [labRuns, testLabSql, sample, stored, world, contract];", []],
      ["export type Options = MakeOptions;", []],
    ],
  ],
  [
    "src/apps/lab/InterviewLab.ts",
    [
      ['import { labApiClient } from "./data/labApiClient.ts";', []],
      ['import { sentRequest } from "./testing/sentRequest.ts";', [imports]],
      ['import { setup } from "../../test/domTestSetup.ts";', [imports]],
      ['import { aliased } from "@/test/domTestSetup.ts";', [imports]],
      ["export const lab = [labApiClient, sentRequest, setup, aliased];", []],
    ],
  ],
  [
    // The build-gated Realtime stand-in is the one exception, in the one module that selects it.
    "worker/runtimeLocalConfiguration.ts",
    [
      ['import { standIn } from "./providers/openaiRealtime/testing/standInDriver.ts";', []],
      ['import { held } from "./providers/openaiRealtime/testing/heldClock.ts";', [imports]],
      ['import { test } from "./providers/openaiRealtime/testing/testDriver.ts";', [imports]],
      ["export const local = [standIn, held, test];", []],
    ],
  ],
  [
    // Test code may import test code, and so may the stack harness's own modules.
    "worker/lab/labApi.test.ts",
    [
      ['import { testLabSql } from "./testing/labDatabase.ts";', []],
      ['import { world } from "../runtime-core/run/histories/runner.testing.ts";', []],
      ["export const used = [testLabSql, world];", []],
    ],
  ],
  [
    "src/apps/lab/LabSelectField.test.tsx",
    [
      ['import { sentRequest } from "./testing/sentRequest.ts";', []],
      ['import { setup } from "../../test/domTestSetup.ts";', []],
      ["export const used = [sentRequest, setup];", []],
    ],
  ],
  [
    "stack/harness.ts",
    [
      ['import { sample } from "../worker/runtime/testing/providerLedSamples.ts";', []],
      ["export const used = sample;", []],
    ],
  ],
];

/** Where an application mirrors voiceflare's vendored files in this test. */
const vendorPrefix = "vendor/voiceflare/";

/** The modules an application vendors, which the fences must hold wherever they are mirrored. */
const vendoredModules = modules.filter(([path]) => isVendored(path));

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
      include: [
        "worker/**/*.ts",
        "src/**/*.ts",
        "src/**/*.tsx",
        "stack/**/*.ts",
        "vendor/**/*.ts",
        "vendor/**/*.tsx",
      ],
    }),
  );

  const written = [
    ...modules,
    ...vendoredModules.map(([path, lines]) => [`${vendorPrefix}${path}`, lines] as const),
  ];

  for (const [path, lines] of written) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), `${lines.map(([code]) => code).join("\n")}\n`);
  }

  // Stock oxlint cannot read the policy's effecttsgo plugin; effect-tsgo runs the installed oxlint.
  const effectTsgo = join(root, "node_modules/@effect/tsgo/dist/effect-tsgo.cjs");

  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [effectTsgo, "oxlint", "--format=unix", "worker", "src", "stack", "vendor"],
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

/** The checked rules each line of a module breaks, as `<line> <rule>`, sorted. */
const expectedRules = (lines: readonly FixtureLine[]) =>
  lines.flatMap(([, rules], index) => rules.map((rule) => `${index + 1} ${rule}`)).toSorted();

describe("the lint policy's runtime core fence and import rules", () => {
  it.each(modules)("report exactly the expected rules in %s", (path, lines) => {
    expect((diagnostics.get(path) ?? []).toSorted()).toEqual(expectedRules(lines));
  });

  it.each(vendoredModules)(
    "report the same rules mirrored under vendor/voiceflare/ in %s",
    (path, lines) => {
      expect((diagnostics.get(`${vendorPrefix}${path}`) ?? []).toSorted()).toEqual(
        expectedRules(lines),
      );
    },
  );

  it("mirror every module but test code, Lab, the stack and Runtime's local modules", () => {
    expect(modules.filter(([path]) => !isVendored(path)).map(([path]) => path)).toEqual([
      "worker/runtime-core/run/pass.test.ts",
      "worker/runtime-core/run/effects.test.ts",
      "worker/lab/labEffects.ts",
      "worker/runtime.local.ts",
      "worker/lab.ts",
      "src/lab.ts",
      "worker/runtime/testing/platformHost.ts",
      "worker/lab/labApi.ts",
      "src/apps/lab/InterviewLab.ts",
      "worker/runtimeLocalConfiguration.ts",
      "worker/lab/labApi.test.ts",
      "src/apps/lab/LabSelectField.test.tsx",
      "stack/harness.ts",
    ]);
  });
});
