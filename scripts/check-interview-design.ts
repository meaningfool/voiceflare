/**
 * The interview design check: the traceability and import-boundary check of the runtime target
 * design for the code under `worker/interview/`. It reads the plan's identifiers and fails when:
 *
 * - code under `worker/interview/` or the lists below cite an identifier the plan does not define;
 * - a module lacks a header naming its piece, the identifiers it implements and a link to the
 *   plan, names a piece other than its folder's, or cites identifiers while declaring nothing;
 *   test support implements anything but an example (E, B);
 * - a test or test group is not named after the identifier it proves, or is skipped, left to do
 *   or focused; a compile-time case is cited without an expected-error directive under it;
 * - an import breaks the plan's import rules; a stage module imports I/O, test code, a package
 *   other than effect or a repository module other than package 7's shared types and
 *   lifecycle numbers (R3);
 * - an import crosses the folder's edge against the plan: a file outside `worker/interview/`
 *   other than a test imports it, or a module inside imports from outside anything but the shared
 *   contracts (`worker/shared/`), except that `host/` and the execution drivers may also import
 *   package 7's provider connections and delivery code;
 * - the route table module differs from the plan's route table, apart from the pending rows, or
 *   a route key is not in exactly one row (R2);
 * - an execution offers a capability whose conformance tests do not run against it: a test group
 *   named `D25 · <Execution> · <capability> · …` (D25);
 * - an identifier has no implementing module or no test (or lacks a test on an execution it
 *   must be proven on) and is not pending, or a pending identifier or route row is already
 *   covered or unknown to the plan.
 *
 * What a module's code may use, apart from its imports, is lint's: the `worker/interview/` fence in
 * `.oxlint.anti-slop.json` rejects clocks, random sources, I/O globals, running Effects and module
 * state outside `host/` and the execution drivers (R3, R11).
 *
 * It then reports, for every identifier, its implementing modules and tests. It reads the route
 * table, the route keys and the executions' offers by loading those modules from the tree it
 * checks, so the check is not itself an importer of `worker/interview/`.
 *
 * Plan: ../docs/plans/runtime-target-design.md#traceability
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "@typescript/typescript6";
import { Schema } from "effect";

export type Facet = "Cascade" | "Realtime";

/** An identifier of the plan that no module and test cover yet, and why. */
export type PendingEntry = Readonly<{ id: string; reason: string }>;

/**
 * A row of the plan's route table that the route table module does not have yet, and why. While
 * pending, the module may keep in its place the row it replaces (`replaces`), cell for cell the
 * plan's except the event's name.
 */
export type PendingRoute = Readonly<{ event: string; replaces?: string; reason: string }>;

export type FacetRequirement = Readonly<{ id: string; needs: readonly Facet[] }>;

/** An execution whose offered capabilities need conformance tests, and where it is exported. */
export type CheckedExecution = Readonly<{ facet: Facet; module: string; exportName: string }>;

export type InterviewDesignLists = Readonly<{
  pending: readonly PendingEntry[];
  pendingRoutes: readonly PendingRoute[];
  executionFacets: readonly FacetRequirement[];
  executions: readonly CheckedExecution[];
}>;

const bothExecutions = ["Cascade", "Realtime"] as const;

/**
 * The lists the check reads for the code under `worker/interview/`. The pending lists only
 * shrink: an entry leaves when it is covered, and the check fails while a covered entry stays.
 * They held what the plan gained after Phase A's spike until the core implemented it (#1075).
 */
export const interviewDesignLists: InterviewDesignLists = {
  pending: [],
  pendingRoutes: [],
  /** Identifiers each execution must prove on its own: permanent, unlike the pending lists. */
  executionFacets: [
    "D8",
    "D9",
    "D13",
    "D17",
    "R7",
    "R9",
    "R10",
    "X1",
    "X2",
    "X3",
    "X4",
    "X5",
    "X6",
    "X7",
    "X8",
    "X9",
    "E0",
    "E1",
    "E2",
    "E3",
    "E4",
    "E5",
    "E6",
    "B1",
    "B2",
    "E7",
    "D28",
    "D20",
    "D22",
    "D29",
  ]
    .map((id): FacetRequirement => ({ id, needs: bothExecutions }))
    .concat([{ id: "B3", needs: ["Realtime"] }]),
  executions: [
    {
      facet: "Cascade",
      module: "worker/interview/executions/cascade/performer.ts",
      exportName: "cascadeExecution",
    },
    {
      facet: "Realtime",
      module: "worker/interview/executions/realtime/performer.ts",
      exportName: "defaultRealtime",
    },
  ],
};

/** The one identifier no test can prove: it names things. The list is fixed. */
const notTestable: ReadonlyMap<string, string> = new Map([
  ["D16", "Names only: checked by review of module headers and folder names, not by a test."],
]);

const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const interviewFolder = "worker/interview";
const planFile = "docs/plans/runtime-target-design.md";
const sourceRoots = ["worker", "src", "apps", "tools", "scripts", "tooling", "tests"];
const skippedDirectories = new Set(["node_modules", "dist", ".wrangler", ".astro", "generated"]);
const sourceFile = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
const identifierPattern = /\b[SDRXEB]\d+\b/gu;
const facets: readonly Facet[] = ["Cascade", "Realtime"];

/** Packages a stage module may import: Effect, its schema library and typed timers (D26). */
const allowedPackages = new Set(["effect"]);

/** Repository modules a stage module may import values from: package 7's lifecycle numbers. */
const allowedRepositoryValues = new Set(["worker/shared/contracts/interviewLifecyclePolicy.ts"]);

/** The shared contracts: the only repository folder the new runtime imports from. */
const sharedContracts = "worker/shared/";

/**
 * The Runtime worker's entries, which serve the host from the switch-over: the full Runtime
 * (`worker/runtime.ts`, its combinations in `worker/runtime.local.ts`), each deployment's own
 * (`worker/runtime.<deployment>.ts`), the routes they share (`worker/runtimeWorker.ts`), and the
 * Alchemy-native Worker and Run controller they make (`worker/runtimeHost.ts`).
 */
const isRuntimeEntry = (path: string) =>
  /^worker\/runtime(?:\.[a-z]+|Worker|Host)?\.ts$/u.test(path);

/** Package 7's provider connections and delivery code, for `host/` and the drivers only. */
const package7Connections = [
  "worker/providers/",
  "worker/runtimeHostDelivery.ts",
  "worker/runtime/runtimeDelivery.ts",
  "worker/runtime/applicationCallbacks.ts",
];

const routeSchema = Schema.Struct({
  event: Schema.String,
  keys: Schema.Array(Schema.String),
  translate: Schema.String,
  design: Schema.String,
  lifecycle: Schema.String,
  carryOut: Schema.String,
  record: Schema.String,
});

type RouteRow = Readonly<{ event: string; keys: readonly string[]; cells: readonly string[] }>;

/** The route table module's rows, as the check compares them with the plan. */
const decodeRouteRows = Schema.decodeUnknownSync(Schema.Array(routeSchema));

const decodeRouteTable = (raw: unknown): readonly RouteRow[] =>
  decodeRouteRows(raw).map((row) => ({
    event: row.event,
    keys: row.keys,
    cells: [row.event, row.translate, row.design, row.lifecycle, row.carryOut, row.record],
  }));

/** Every route key the pass knows. */
const decodeRouteKeys: (raw: unknown) => readonly string[] = Schema.decodeUnknownSync(
  Schema.Array(Schema.String),
);

const decodeExecution = Schema.decodeUnknownSync(
  Schema.Struct({ capabilities: Schema.Array(Schema.Struct({ name: Schema.String })) }),
);

/** The names of the capabilities an execution offers. */
const decodeExecutionOffers = (raw: unknown): readonly string[] =>
  decodeExecution(raw).capabilities.map((capability) => capability.name);

type PlanIdentifier = Readonly<{ id: string; title: string }>;

type Header = Readonly<{
  piece: string | null;
  implementsIds: readonly string[];
  plan: string | null;
  io: boolean;
}>;

type Module = Readonly<{
  path: string;
  source: ts.SourceFile;
  header: Header;
  piece: string | null;
}>;

type TestCase = Readonly<{
  name: string;
  ids: readonly string[];
  facet: Facet | null;
  /** The part of the name after the facet, such as a capability's name. */
  after: string | null;
}>;

type Target =
  | Readonly<{ kind: "interview"; path: string; piece: string | null }>
  | Readonly<{ kind: "repository"; path: string }>
  | Readonly<{ kind: "builtin" }>
  | Readonly<{ kind: "package"; name: string }>;

type ImportInfo = Readonly<{ specifier: string; typeOnly: boolean }>;

export type InterviewDesignResult = Readonly<{ problems: readonly string[]; report: string }>;

/** Runs every rule over the tree at `root` and reports each identifier's coverage. */
export async function checkInterviewDesign({
  root = repositoryRoot,
  lists = interviewDesignLists,
}: { root?: string; lists?: InterviewDesignLists } = {}): Promise<InterviewDesignResult> {
  const problems: string[] = [];
  const interviewRoot = join(root, interviewFolder);
  const planPath = join(root, planFile);
  const display = (path: string): string => relative(root, path).split(sep).join("/");
  const fromRoot = display;

  const planText = readFileSync(planPath, "utf8");
  const planIdentifiers = readPlanIdentifiers(planText);
  const known = new Set(planIdentifiers.map(({ id }) => id));
  const interviewFiles = listFiles(interviewRoot).filter((path) => path.endsWith(".ts"));

  const modules: Module[] = interviewFiles
    .filter((path) => !isTestFile(path))
    .map((path) => {
      const text = readFileSync(path, "utf8");

      return {
        path,
        source: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true),
        header: readHeader(text),
        piece: pieceOf(path),
      };
    });

  const testSupport = interviewFiles
    .filter((path) => path.endsWith(".testing.ts"))
    .map((path) => ({ path, header: readHeader(readFileSync(path, "utf8")) }));

  const ioModules = new Set(modules.flatMap(({ header, path }) => (header.io ? [path] : [])));
  const tests = interviewFiles.filter(isTestFile).flatMap((path) => testCasesOf(path));

  checkPlanIdentifiers();
  checkCitations();
  checkHeaders();
  checkImports();
  checkInwardEdge();
  await checkRouteTable();
  await checkConformance();
  const report = checkCoverage();

  return { problems, report };

  function pieceOf(path: string): string | null {
    const parts = relative(interviewRoot, path).split(sep);
    const [first, second] = parts;

    if (first === undefined || first === "..") return null;

    if (parts.length === 1) return first === "catalog.ts" ? "catalog" : null;

    if ((first === "executions" || first === "designs") && second !== undefined)
      return `${first}/${second}`;

    return first;
  }

  /** A driver of an execution: a module of `executions/<execution>/` named `driver…`. */
  function isDriver(path: string): boolean {
    const parts = relative(interviewRoot, path).split(sep);

    return (
      parts.length === 3 &&
      parts[0] === "executions" &&
      parts[1] !== "contract" &&
      (parts[2] ?? "").startsWith("driver")
    );
  }

  function checkPlanIdentifiers(): void {
    if (planIdentifiers.length === 0) problems.push("the plan defines no identifiers");
    const seen = new Set<string>();

    for (const { id } of planIdentifiers) {
      if (seen.has(id)) problems.push(`the plan defines ${id} twice`);
      seen.add(id);
    }
  }

  function checkCitations(): void {
    for (const path of interviewFiles) {
      const lines = readFileSync(path, "utf8").split("\n");
      lines.forEach((line, index) => {
        for (const match of line.matchAll(identifierPattern))
          if (!known.has(match[0]))
            problems.push(
              `${display(path)}:${index + 1} cites ${match[0]}, which the plan does not define`,
            );
      });
    }

    const listed = [
      ...lists.pending.map(({ id }) => id),
      ...lists.executionFacets.map(({ id }) => id),
      ...notTestable.keys(),
    ];

    for (const id of listed)
      if (!known.has(id)) problems.push(`the check's lists name ${id}, unknown to the plan`);
  }

  function checkHeaders(): void {
    for (const { path, header, piece, source } of modules) {
      const where = display(path);

      if (header.piece === null) problems.push(`${where} has no "Piece:" in its header`);
      else if (header.piece !== piece)
        problems.push(`${where} names piece "${header.piece}" but sits in "${piece ?? "?"}"`);

      if (header.plan === null) problems.push(`${where} has no "Plan:" link in its header`);
      else if (resolve(dirname(path), header.plan.replace(/#.*$/u, "")) !== planPath)
        problems.push(`${where} links ${header.plan}, which is not the plan`);

      for (const id of header.implementsIds)
        if (!known.has(id))
          problems.push(`${where} implements ${id}, which the plan does not define`);

      if (header.implementsIds.length > 0 && !declaresSomething(source))
        problems.push(`${where} cites identifiers in its header but declares nothing`);
    }

    for (const { path, header } of testSupport)
      for (const id of header.implementsIds)
        if (!isExample(id))
          problems.push(
            `${display(path)} is test support and implements ${id}; test support implements only examples (E, B)`,
          );
  }

  function testCasesOf(path: string): readonly TestCase[] {
    const text = readFileSync(path, "utf8");

    const names = path.endsWith(".test.ts")
      ? testNamesOf(path, text)
      : path.endsWith(".typecheck.ts")
        ? typeCaseNamesOf(path, text)
        : [];

    return names.map((name) => {
      const parts = name.split(" · ");
      const ids: string[] = [];
      let index = 0;

      for (; index < parts.length; index += 1) {
        const part = parts[index] ?? "";

        if (!/^[SDRXEB]\d+$/u.test(part)) break;
        ids.push(part);
      }

      const next = parts[index] ?? "";

      if (ids.length === 0)
        problems.push(
          `${display(path)}: test "${name}" does not start with the identifier it proves`,
        );
      const facet = facets.find((candidate) => candidate === next) ?? null;

      return { name, ids, facet, after: facet === null ? null : (parts[index + 1] ?? null) };
    });
  }

  /** The names of a test file's tests and groups; a skipped, to-do or focused one is a problem. */
  function testNamesOf(path: string, text: string): readonly string[] {
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const names: string[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;

        if (
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          testFunctions.has(callee.expression.text) &&
          disabling.has(callee.name.text)
        )
          problems.push(`${display(path)}: ${callee.getText(source)} is not allowed`);

        if (ts.isIdentifier(callee) && testFunctions.has(callee.text)) {
          const [first, second] = node.arguments;
          const name = first !== undefined && ts.isStringLiteralLike(first) ? first.text : null;

          if (name === null) problems.push(`${display(path)}: a test without a literal name`);
          else names.push(name);

          if (second !== undefined && ts.isObjectLiteralExpression(second))
            for (const property of second.properties)
              if (
                property.name !== undefined &&
                ts.isIdentifier(property.name) &&
                disabling.has(property.name.text)
              )
                problems.push(`${display(path)}: test "${name ?? "?"}" is ${property.name.text}`);
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(source);

    return names;
  }

  /** A compile-time case counts only with an expected-error directive before the next case. */
  function typeCaseNamesOf(path: string, text: string): readonly string[] {
    const cases = [...text.matchAll(/^\s*\/\/\s*([SDRXEB]\d+ · .*)$/gmu)];

    return cases.flatMap((match, index) => {
      const name = match.at(1) ?? "";
      const end = cases[index + 1]?.index ?? text.length;

      if (!text.slice(match.index, end).includes(expectedErrorDirective)) {
        problems.push(
          `${display(path)}: compile-time case "${name}" has no ${expectedErrorDirective}`,
        );

        return [];
      }

      return [name];
    });
  }

  function targetOf(from: string, specifier: string): Target {
    if (specifier.startsWith("node:") || builtinModules.includes(specifier))
      return { kind: "builtin" };

    if (!specifier.startsWith(".")) return { kind: "package", name: specifier };
    const path = resolve(dirname(from), specifier);

    return path.startsWith(interviewRoot + sep)
      ? { kind: "interview", path, piece: pieceOf(path) }
      : { kind: "repository", path };
  }

  function checkImports(): void {
    for (const { path, header, piece, source } of modules) {
      for (const { specifier, typeOnly } of importsOf(source)) {
        const target = targetOf(path, specifier);
        const where = `${display(path)} imports ${specifier}`;

        if (target.kind === "builtin" && !header.io)
          problems.push(`${where}: a stage module imports I/O (R3)`);

        if (target.kind === "package" && !header.io && !allowedPackages.has(target.name))
          problems.push(`${where}: a stage module imports a package other than effect (R3)`);

        if (target.kind === "repository") {
          const outside = fromRoot(target.path);
          const connection = package7Connections.some((prefix) => outside.startsWith(prefix));
          const mayConnect = piece === "host" || isDriver(path);

          if (!outside.startsWith(sharedContracts) && !(connection && mayConnect))
            problems.push(
              `${where}: from outside, worker/interview/ imports only worker/shared/; only host/ and the execution drivers also import package 7's provider connections and delivery code`,
            );

          if (!header.io) {
            const allowed = typeOnly
              ? outside.startsWith(sharedContracts)
              : allowedRepositoryValues.has(outside);

            if (!allowed)
              problems.push(
                `${where}: a stage module imports only package 7's shared types and lifecycle numbers (R3)`,
              );
          }
        }

        if (target.kind !== "interview") {
          if (isDesign(piece))
            problems.push(`${where}: a design imports only designs/api and capabilities/`);
          continue;
        }

        if (isTestFile(target.path)) problems.push(`${where}: a module imports test code`);

        if (ioModules.has(target.path) && !header.io)
          problems.push(`${where}: a stage module imports an I/O module (R3)`);

        for (const rule of importRules(piece, target.piece)) problems.push(`${where}: ${rule}`);
      }
    }
  }

  /**
   * Nothing outside `worker/interview/` imports it, except tests and the Runtime worker's entries,
   * which serve the host (`host/`) from the switch-over (#1080).
   */
  function checkInwardEdge(): void {
    const hostRoot = join(interviewRoot, "host");

    for (const directory of sourceRoots) {
      const absolute = join(root, directory);

      if (!existsSync(absolute)) continue;

      for (const path of listFiles(absolute)) {
        if (!sourceFile.test(path) || path.startsWith(interviewRoot + sep)) continue;

        if (isOutsideTest(fromRoot(path))) continue;
        const entry = isRuntimeEntry(fromRoot(path));
        const text = readFileSync(path, "utf8");

        // Any relative path into the folder from outside names its segment.
        if (!text.includes("interview")) continue;
        const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

        for (const specifier of allSpecifiersOf(source)) {
          if (!specifier.startsWith(".")) continue;
          const target = resolve(dirname(path), specifier);

          if (entry && target.startsWith(hostRoot + sep)) continue;

          if (target === interviewRoot || target.startsWith(interviewRoot + sep))
            problems.push(
              `${display(path)} imports ${specifier}: nothing outside worker/interview/ imports it, except tests and the Runtime worker's entries, which import host/ only`,
            );
        }
      }
    }
  }

  async function checkRouteTable(): Promise<void> {
    const section = planText.slice(planText.indexOf("## Route table"));

    const planRows = section
      .slice(0, section.indexOf("\n## ", 1))
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .slice(2)
      .map((line) =>
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );

    const routeTable = await loadExport(
      "worker/interview/run/routeTable.ts",
      "routeTable",
      decodeRouteTable,
    );

    const routeKeys = await loadExport(
      "worker/interview/run/events.ts",
      "routeKeys",
      decodeRouteKeys,
    );

    if (routeTable === null || routeKeys === null) return;

    const planEvents = new Set(planRows.map((cells) => cells[0] ?? ""));
    const moduleEvents = new Set(routeTable.map((row) => row.event));

    for (const route of lists.pendingRoutes) {
      if (!planEvents.has(route.event))
        problems.push(`the pending route row "${route.event}" is not in the plan's route table`);

      if (moduleEvents.has(route.event))
        problems.push(
          `the route table module has the row "${route.event}": remove it from the pending rows`,
        );
    }

    const expected = planRows.flatMap((cells): (readonly string[])[] => {
      const route = lists.pendingRoutes.find(({ event }) => event === cells[0]);

      if (route === undefined) return [cells];

      return route.replaces === undefined ? [] : [[route.replaces, ...cells.slice(1)]];
    });

    if (expected.length !== routeTable.length)
      problems.push(
        `the plan's route table has ${expected.length} rows besides the pending ones, the module ${routeTable.length}`,
      );
    expected.forEach((cells, index) => {
      const row = routeTable[index];

      if (row === undefined) return;

      if (row.cells.join(" | ") !== cells.join(" | "))
        problems.push(
          `route table row ${index + 1} differs from the plan:\n    plan:   ${cells.join(" | ")}\n    module: ${row.cells.join(" | ")}`,
        );
    });

    for (const key of routeKeys) {
      const count = routeTable.filter((row) => row.keys.includes(key)).length;

      if (count !== 1) problems.push(`route key ${key} is in ${count} route table rows, not one`);
    }
  }

  /** Each capability an execution offers has its conformance tests run against that execution. */
  async function checkConformance(): Promise<void> {
    for (const { facet, module, exportName } of lists.executions) {
      const offers = await loadExport(module, exportName, decodeExecutionOffers);

      for (const capability of offers ?? [])
        if (
          !tests.some(
            (test) => test.ids.includes("D25") && test.facet === facet && test.after === capability,
          )
        )
          problems.push(
            `${facet} offers ${capability}, but no "D25 · ${facet} · ${capability} · …" test runs its conformance tests`,
          );
    }
  }

  /** Loads one export of a module of the checked tree through its decoder. */
  async function loadExport<Owned>(
    module: string,
    exportName: string,
    decode: (input: unknown) => Owned,
  ): Promise<Owned | null> {
    let namespace: unknown;

    try {
      namespace = await import(pathToFileURL(join(root, module)).href);
    } catch (error) {
      problems.push(`${module} could not be loaded: ${String(error)}`);

      return null;
    }

    try {
      const exported: unknown =
        typeof namespace === "object" && namespace !== null
          ? Object.entries(namespace).find(([name]) => name === exportName)?.[1]
          : undefined;

      return decode(exported);
    } catch {
      problems.push(`${module} does not export ${exportName} in the shape the check reads`);

      return null;
    }
  }

  function checkCoverage(): string {
    const pendingById = new Map<string, PendingEntry>();

    for (const entry of lists.pending) {
      if (pendingById.has(entry.id)) problems.push(`pending lists ${entry.id} twice`);
      pendingById.set(entry.id, entry);
    }

    const needsById = new Map(lists.executionFacets.map(({ id, needs }) => [id, needs]));

    for (const id of notTestable.keys())
      if (pendingById.has(id)) problems.push(`${id} is both pending and not testable`);

    const implementingModules = [
      ...modules.map(({ path, header }) => ({ path, ids: header.implementsIds })),
      ...testSupport.map(({ path, header }) => ({
        path,
        ids: header.implementsIds.filter(isExample),
      })),
    ];

    const lines = ["| ID | Modules | Tests | Status |", "| --- | --- | --- | --- |"];
    const counts = { covered: 0, pending: 0, untestable: 0 };

    for (const { id } of planIdentifiers) {
      const implementing = implementingModules.flatMap(({ ids, path }) =>
        ids.includes(id) ? [relative(interviewRoot, path).split(sep).join("/")] : [],
      );

      const proving = tests.filter(({ ids }) => ids.includes(id));
      const entry = pendingById.get(id);
      const needs = needsById.get(id) ?? [];
      const missingFacets = needs.filter((facet) => !proving.some((test) => test.facet === facet));
      const covered = implementing.length > 0 && proving.length > 0 && missingFacets.length === 0;
      let status: string;
      const untestable = notTestable.get(id);

      if (untestable !== undefined) {
        status = `not testable: ${untestable}`;
        counts.untestable += 1;
      } else if (entry !== undefined) {
        if (covered) problems.push(`${id} is covered: remove it from the pending list`);
        status = `pending: ${entry.reason}`;
        counts.pending += 1;
      } else {
        if (implementing.length === 0)
          problems.push(`${id} has no implementing module and is not pending`);

        if (proving.length === 0) problems.push(`${id} has no test and is not pending`);

        if (missingFacets.length > 0)
          problems.push(`${id} has no ${missingFacets.join(" or ")} test and is not pending`);
        status = "covered";
        counts.covered += 1;
      }

      lines.push(`| ${id} | ${implementing.join(", ") || "–"} | ${proving.length} | ${status} |`);
    }

    for (const route of lists.pendingRoutes)
      lines.push(`| route row | ${route.event} | – | pending: ${route.reason} |`);
    lines.push(
      "",
      `${counts.covered} covered, ${counts.pending} pending, ${counts.untestable} not testable, of ${planIdentifiers.length} identifiers; ${lists.pendingRoutes.length} route table rows pending.`,
    );

    return lines.join("\n");
  }
}

const expectedErrorDirective = ["@ts", "expect-error"].join("-");
const testFunctions = new Set(["test", "it", "describe"]);
const disabling = new Set(["skip", "todo", "only", "skipIf", "runIf"]);

function readPlanIdentifiers(text: string): readonly PlanIdentifier[] {
  const found: PlanIdentifier[] = [];

  for (const line of text.split("\n")) {
    const stage = /^\|\s*(S\d+)\s*\|\s*([^|]+?)\s*\|/u.exec(line);
    const stageId = stage?.at(1);

    if (stageId !== undefined) found.push({ id: stageId, title: stage?.at(2) ?? "" });
  }

  // A bullet's bold title may wrap onto the next lines.
  for (const bullet of text.matchAll(/^-\s+\*\*([DRXEB]\d+)\.\s*([^*]*)\*\*/gmu)) {
    const bulletId = bullet.at(1);

    if (bulletId !== undefined)
      found.push({ id: bulletId, title: (bullet.at(2) ?? "").replace(/\s+/gu, " ").trim() });
  }

  return found;
}

function readHeader(text: string): Header {
  const block = /^\/\*\*([\s\S]*?)\*\//u.exec(text)?.at(1) ?? "";

  const field = (name: string): string | null =>
    new RegExp(`^\\s*\\*\\s*${name}:\\s*(.+)$`, "mu").exec(block)?.at(1)?.trim() ?? null;

  const implementsField = field("Implements");

  return {
    piece: field("Piece"),
    implementsIds:
      implementsField === null || implementsField === "none"
        ? []
        : implementsField.split(",").map((id) => id.trim()),
    plan: field("Plan"),
    io: field("I/O") !== null,
  };
}

/** Whether a module declares anything of its own, beyond imports and re-exports. */
function declaresSomething(source: ts.SourceFile): boolean {
  return source.statements.some(
    (statement) =>
      ts.isFunctionDeclaration(statement) ||
      ts.isVariableStatement(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isEnumDeclaration(statement),
  );
}

function isTestFile(path: string): boolean {
  return /\.(?:test|testing|typecheck)\.ts$/u.test(path);
}

/** A test outside the folder: a test, test support or compile-time file, or the browser suites. */
function isOutsideTest(path: string): boolean {
  return (
    /\.(?:test|testing|typecheck|spec)\.[cm]?[jt]sx?$/u.test(path) ||
    path.split("/").includes("testing") ||
    path.startsWith("tests/")
  );
}

function isExample(id: string): boolean {
  return /^[EB]\d+$/u.test(id);
}

function isDesign(piece: string | null): boolean {
  return piece !== null && piece.startsWith("designs/") && piece !== "designs/api";
}

function importRules(from: string | null, to: string | null): readonly string[] {
  const broken: string[] = [];

  if (from === null || to === null || from === to) return broken;

  if (isDesign(from) && to !== "designs/api" && to !== "capabilities")
    broken.push("a design imports only designs/api and capabilities/");

  if (
    (from === "lifecycle" || from === "record") &&
    (to === "capabilities" ||
      to.startsWith("executions/") ||
      to === "tasks" ||
      to.startsWith("designs/"))
  )
    broken.push(`${from}/ imports nothing from capabilities/, executions/, tasks/ or designs/`);

  if (from.startsWith("executions/") && to !== "executions/contract" && to !== "capabilities")
    broken.push("an execution imports its contract, capabilities/ and its providers only");

  if (from === "capabilities" && (to.startsWith("executions/") || to.startsWith("designs/")))
    broken.push("capabilities/ imports neither designs nor executions");

  if (from === "tasks" && (to === "lifecycle" || to === "record"))
    broken.push("tasks/ never imports lifecycle/ or record/");

  if (isDesign(to) && from !== "catalog") broken.push("only catalog.ts imports individual designs");

  return broken;
}

/** Every static import and re-export of a module, and whether it brings types only. */
function importsOf(source: ts.SourceFile): readonly ImportInfo[] {
  const found: ImportInfo[] = [];

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause;
      const named = clause?.namedBindings;

      const typeOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            named !== undefined &&
            ts.isNamedImports(named) &&
            named.elements.every((element) => element.isTypeOnly)));

      found.push({ specifier: statement.moduleSpecifier.text, typeOnly });
    }

    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const clause = statement.exportClause;

      const typeOnly =
        statement.isTypeOnly ||
        (clause !== undefined &&
          ts.isNamedExports(clause) &&
          clause.elements.every((element) => element.isTypeOnly));

      found.push({ specifier: statement.moduleSpecifier.text, typeOnly });
    }
  }

  return found;
}

/**
 * Every module a file names: static imports and re-exports, `import(…)` and `require(…)` with a
 * literal, and `typeof import(…)` types.
 */
function allSpecifiersOf(source: ts.SourceFile): readonly string[] {
  const found = importsOf(source).map(({ specifier }) => specifier);

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const [first] = node.arguments;

      const loads =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require");

      if (loads && first !== undefined && ts.isStringLiteralLike(first)) found.push(first.text);
    }

    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      found.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };

  visit(source);

  return found;
}

function listFiles(directory: string): string[] {
  const files: string[] = [];

  if (!existsSync(directory)) return files;

  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name))
        files.push(...listFiles(join(directory, entry.name)));
    } else if (entry.isFile()) {
      files.push(join(directory, entry.name));
    }
  }

  return files;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, report } = await checkInterviewDesign();
  process.stdout.write(`${report}\n`);

  if (problems.length > 0) {
    process.stderr.write(
      `\nInterview design check failed with ${problems.length} problem(s):\n${problems.map((problem) => `- ${problem}`).join("\n")}\n`,
    );
    process.exitCode = 1;
  } else process.stdout.write("\nInterview design check passed.\n");
}
