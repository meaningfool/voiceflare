import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkInterviewDesign, type InterviewDesignLists } from "./check-interview-design.ts";

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const plan = `# Plan

| ID  | Stage     |
| --- | --------- |
| S1  | Translate |

- **D1. One decision.** Text.
- **D16. Names.** Text.
- **D25. Capabilities.** Text.

## Route table

| Event | S1 Translate | S2 Design | S3 Lifecycle | S4 Carry out | S5 Record |
| --- | --- | --- | --- | --- | --- |
| Stop (browser) | – | – | yes | yes | yes |
| Restart (Runtime) | – | – | yes | fresh, if not yet ended | yes |

## Code structure
`;

const header = (piece: string, ids: string, depth: number, extra = "") =>
  `/**\n * Fixture.\n *\n * Piece: ${piece}\n * Implements: ${ids}\n${extra} * Plan: ${"../".repeat(depth)}docs/plans/runtime-target-design.md#traceability\n */\n`;

const routeRow = (event: string, key: string, carryOut: string) =>
  `{ event: ${JSON.stringify(event)}, keys: [${JSON.stringify(key)}], translate: "–", design: "–", lifecycle: "yes", carryOut: ${JSON.stringify(carryOut)}, record: "yes" }`;

const stopRow = routeRow("Stop (browser)", "stop", "yes");
const restartRow = routeRow("Restart (Runtime)", "restart", "fresh, if not yet ended");

/** A file of a fixture tree: its path from the root, and its text. */
type FixtureFile = readonly [path: string, text: string];

/** A tree that passes: the plan's identifiers each have a module and a test. */
const validTree: readonly FixtureFile[] = [
  ["docs/plans/runtime-target-design.md", plan],
  ["worker/interview/run/pass.ts", `${header("run", "S1, D1", 3)}export const pass = 1;\n`],
  [
    "worker/interview/run/routeTable.ts",
    `${header("run", "none", 3)}export const routeTable = [${stopRow}, ${restartRow}];\n`,
  ],
  [
    "worker/interview/run/events.ts",
    `${header("run", "none", 3)}export const routeKeys = ["stop", "restart"];\n`,
  ],
  [
    "worker/interview/capabilities/capability.ts",
    `${header("capabilities", "D25", 3)}export const automaticReply = { name: "automatic_reply" };\n`,
  ],
  [
    "worker/interview/executions/cascade/performer.ts",
    `${header("executions/cascade", "none", 4)}import { automaticReply } from "../../capabilities/capability.ts";\nexport const cascadeExecution = { name: "cascade", capabilities: [automaticReply] };\n`,
  ],
  [
    "worker/interview/run/pass.test.ts",
    `import { test } from "vitest";\ntest("S1 · D1 · a pass", () => {});\n`,
  ],
  [
    "worker/interview/executions/cascade/conformance.test.ts",
    `import { describe, test } from "vitest";\ndescribe("D25 · Cascade · automatic_reply · conformance", () => {\n  test("D25 · a case", () => {});\n});\n`,
  ],
];

const lists: InterviewDesignLists = {
  pending: [],
  pendingRoutes: [],
  executionFacets: [],
  executions: [
    {
      facet: "Cascade",
      module: "worker/interview/executions/cascade/performer.ts",
      exportName: "cascadeExecution",
    },
  ],
};

async function check(
  changes: readonly FixtureFile[] = [],
  fixtureLists: InterviewDesignLists = lists,
) {
  const root = await mkdtemp(join(tmpdir(), "interview-design-"));
  temporary.push(root);

  for (const [path, text] of new Map([...validTree, ...changes])) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }

  return checkInterviewDesign({ root, lists: fixtureLists });
}

describe("interview design check", () => {
  it("accepts the repository's interview runtime", async () => {
    expect((await checkInterviewDesign()).problems).toEqual([]);
  }, 15_000);

  it("accepts a tree whose identifiers each have a module and a test", async () => {
    const result = await check();
    expect(result.problems).toEqual([]);
    expect(result.report).toContain("3 covered, 0 pending, 1 not testable, of 4 identifiers");
  });

  it("fails when an identifier has no implementing module or no test", async () => {
    expect(
      (
        await check([
          ["worker/interview/run/pass.ts", `${header("run", "S1", 3)}export const pass = 1;\n`],
          [
            "worker/interview/run/pass.test.ts",
            `import { test } from "vitest";\ntest("D1 · a pass", () => {});\n`,
          ],
        ])
      ).problems,
    ).toEqual([
      "S1 has no test and is not pending",
      "D1 has no implementing module and is not pending",
    ]);
  });

  it("fails when code cites an identifier the plan does not define", async () => {
    expect(
      (
        await check([
          [
            "worker/interview/run/pass.ts",
            `${header("run", "S1, D1", 3)}// R99 holds here.\nexport const pass = 1;\n`,
          ],
        ])
      ).problems,
    ).toEqual(["worker/interview/run/pass.ts:8 cites R99, which the plan does not define"]);
  });

  it("fails when an import breaks the plan's import rules", async () => {
    expect(
      (
        await check([
          [
            "worker/interview/designs/original/design.ts",
            `${header("designs/original", "none", 4)}import { cascadeExecution } from "../../executions/cascade/performer.ts";\nexport const design = cascadeExecution;\n`,
          ],
          [
            "worker/interview/lifecycle/lifecycle.ts",
            `${header("lifecycle", "none", 3)}import { automaticReply } from "../capabilities/capability.ts";\nexport const lifecycle = automaticReply;\n`,
          ],
        ])
      ).problems,
    ).toEqual([
      "worker/interview/designs/original/design.ts imports ../../executions/cascade/performer.ts: a design imports only designs/api and capabilities/",
      "worker/interview/lifecycle/lifecycle.ts imports ../capabilities/capability.ts: lifecycle/ imports nothing from capabilities/, executions/, tasks/ or designs/",
    ]);
  });

  it("fails when a file outside the folder imports it, other than a test or the Runtime worker's entries importing host/", async () => {
    const refused = (path: string, specifier: string) =>
      `${path} imports ${specifier}: nothing outside worker/interview/ imports it, except tests and the Runtime worker's entries, which import host/ only`;

    expect(
      (
        await check([
          [
            "worker/runtime.local.ts",
            `import { pass } from "./interview/run/pass.ts";\nimport { host } from "./interview/host/host.ts";\nexport const entry = [pass, host];\n`,
          ],
          [
            "worker/runtime.staging.ts",
            `import { pass } from "./interview/run/pass.ts";\nimport { host } from "./interview/host/host.ts";\nexport const entry = [pass, host];\n`,
          ],
          [
            "worker/runtimeWorker.ts",
            `import { catalog } from "./interview/host/selections.ts";\nexport const routes = catalog;\n`,
          ],
          [
            "worker/runtimeHostDelivery.ts",
            `import { host } from "./interview/host/host.ts";\nexport const delivery = host;\n`,
          ],
          ["src/view.ts", `export type Pass = typeof import("../worker/interview/run/pass.ts");\n`],
          [
            "worker/lab.ts",
            `import { host } from "./interview/host/host.ts";\nexport const lab = host;\n`,
          ],
          [
            "worker/runtime.test.ts",
            `import { pass } from "./interview/run/pass.ts";\nexport const probe = pass;\n`,
          ],
        ])
      ).problems,
    ).toEqual([
      refused("worker/lab.ts", "./interview/host/host.ts"),
      refused("worker/runtime.local.ts", "./interview/run/pass.ts"),
      refused("worker/runtime.staging.ts", "./interview/run/pass.ts"),
      refused("worker/runtimeHostDelivery.ts", "./interview/host/host.ts"),
      refused("src/view.ts", "../worker/interview/run/pass.ts"),
    ]);
  });

  it("fails when a module imports from outside anything but the shared contracts, except host/ and the drivers' provider connections and delivery", async () => {
    const io = " * I/O: a fixture driver.\n";
    expect(
      (
        await check([
          ["worker/shared/contracts/start.ts", "export type Start = string;\n"],
          ["worker/providers/openai/connection.ts", "export const connect = 1;\n"],
          ["worker/runtimeHostDelivery.ts", "export const deliver = 1;\n"],
          ["worker/runtime/controller.ts", "export const controller = 1;\n"],
          [
            "worker/interview/run/start.ts",
            `${header("run", "none", 3)}import type { Start } from "../../shared/contracts/start.ts";\nexport type Started = Start;\n`,
          ],
          [
            "worker/interview/executions/cascade/driver.ts",
            `${header("executions/cascade", "none", 4, io)}import { connect } from "../../../providers/openai/connection.ts";\nexport const driver = connect;\n`,
          ],
          [
            "worker/interview/host/delivery.ts",
            `${header("host", "none", 3, io)}import { deliver } from "../../runtimeHostDelivery.ts";\nexport const delivery = deliver;\n`,
          ],
          [
            "worker/interview/host/controller.ts",
            `${header("host", "none", 3, io)}import { controller } from "../../runtime/controller.ts";\nexport const host = controller;\n`,
          ],
          [
            "worker/interview/executions/cascade/carryOut.ts",
            `${header("executions/cascade", "none", 4, io)}import { connect } from "../../../providers/openai/connection.ts";\nexport const carryOut = connect;\n`,
          ],
        ])
      ).problems,
    ).toEqual([
      "worker/interview/executions/cascade/carryOut.ts imports ../../../providers/openai/connection.ts: from outside, worker/interview/ imports only worker/shared/; only host/ and the execution drivers also import package 7's provider connections and delivery code",
      "worker/interview/host/controller.ts imports ../../runtime/controller.ts: from outside, worker/interview/ imports only worker/shared/; only host/ and the execution drivers also import package 7's provider connections and delivery code",
    ]);
  });

  it("fails when the route table module differs from the plan's", async () => {
    expect(
      (
        await check([
          [
            "worker/interview/run/routeTable.ts",
            `${header("run", "none", 3)}export const routeTable = [${routeRow("Stop (browser)", "stop", "–")}, ${restartRow}];\n`,
          ],
        ])
      ).problems,
    ).toEqual([
      "route table row 1 differs from the plan:\n    plan:   Stop (browser) | – | – | yes | yes | yes\n    module: Stop (browser) | – | – | yes | – | yes",
    ]);
  });

  it("skips a pending route row the module lacks, or holds under the name it replaces, and fails once the module has it", async () => {
    const planWithRows = plan.replace(
      "| Restart (Runtime)",
      "| Usage reported (driver) | yes | – | – | – | yes |\n| Browser presence report (browser) | – | – | yes | – | yes |\n| Restart (Runtime)",
    );

    const oldPresence = routeRow("Browser presence lost or back (browser)", "presence", "–");

    const pendingLists: InterviewDesignLists = {
      ...lists,
      pendingRoutes: [
        { event: "Usage reported (driver)", reason: "Later." },
        {
          event: "Browser presence report (browser)",
          replaces: "Browser presence lost or back (browser)",
          reason: "Later.",
        },
      ],
    };

    const tree: readonly FixtureFile[] = [
      ["docs/plans/runtime-target-design.md", planWithRows],
      [
        "worker/interview/run/routeTable.ts",
        `${header("run", "none", 3)}export const routeTable = [${stopRow}, ${oldPresence}, ${restartRow}];\n`,
      ],
      [
        "worker/interview/run/events.ts",
        `${header("run", "none", 3)}export const routeKeys = ["stop", "presence", "restart"];\n`,
      ],
    ];

    expect((await check(tree, pendingLists)).problems).toEqual([]);
    expect((await check(tree)).problems).toEqual(
      expect.arrayContaining([
        "the plan's route table has 4 rows besides the pending ones, the module 3",
      ]),
    );
    const usage = routeRow("Usage reported (driver)", "usage", "–");
    expect(
      (
        await check(
          [
            ...tree,
            [
              "worker/interview/run/routeTable.ts",
              `${header("run", "none", 3)}export const routeTable = [${stopRow}, ${usage}, ${oldPresence}, ${restartRow}];\n`,
            ],
          ],
          pendingLists,
        )
      ).problems,
    ).toEqual(
      expect.arrayContaining([
        'the route table module has the row "Usage reported (driver)": remove it from the pending rows',
      ]),
    );
  });

  it("fails when an execution offers a capability whose conformance tests do not run against it", async () => {
    expect(
      (
        await check([
          [
            "worker/interview/executions/cascade/conformance.test.ts",
            `import { test } from "vitest";\ntest("D25 · Cascade · tool_calls · conformance", () => {});\n`,
          ],
        ])
      ).problems,
    ).toEqual([
      'Cascade offers automatic_reply, but no "D25 · Cascade · automatic_reply · …" test runs its conformance tests',
    ]);
  });

  it("reports a route table, route keys or execution offers it cannot read", async () => {
    expect(
      (
        await check([
          [
            "worker/interview/run/routeTable.ts",
            `${header("run", "none", 3)}export const routeTable = [{ event: "Stop (browser)", keys: ["stop"], translate: "–", design: "–", lifecycle: "yes", record: "yes" }, ${restartRow}];\n`,
          ],
          [
            "worker/interview/run/events.ts",
            `${header("run", "none", 3)}export const routeKeys = ["stop", 2];\n`,
          ],
          [
            "worker/interview/executions/cascade/performer.ts",
            `${header("executions/cascade", "none", 4)}export const cascadeExecution = { name: "cascade", capabilities: [{ version: "1" }] };\n`,
          ],
        ])
      ).problems,
    ).toEqual([
      "worker/interview/run/routeTable.ts does not export routeTable in the shape the check reads",
      "worker/interview/run/events.ts does not export routeKeys in the shape the check reads",
      "worker/interview/executions/cascade/performer.ts does not export cascadeExecution in the shape the check reads",
    ]);
    expect(
      (
        await check([
          [
            "worker/interview/run/routeTable.ts",
            `${header("run", "none", 3)}export const routes = [${stopRow}, ${restartRow}];\n`,
          ],
        ])
      ).problems,
    ).toEqual([
      "worker/interview/run/routeTable.ts does not export routeTable in the shape the check reads",
    ]);
  });

  it("fails while a pending identifier is covered, so the pending list only shrinks", async () => {
    expect(
      (await check([], { ...lists, pending: [{ id: "D1", reason: "Later." }] })).problems,
    ).toEqual(["D1 is covered: remove it from the pending list"]);
  });

  it("fails on a skipped test", async () => {
    expect(
      (
        await check([
          [
            "worker/interview/run/pass.test.ts",
            `import { test } from "vitest";\ntest("S1 · D1 · a pass", () => {});\ntest.skip("D1 · later", () => {});\n`,
          ],
        ])
      ).problems,
    ).toEqual(["worker/interview/run/pass.test.ts: test.skip is not allowed"]);
  });
});
