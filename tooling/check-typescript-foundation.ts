import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { effectEdges, effectFreezes } from "../scripts/check-effect-diagnostics.ts";
import { describeStack } from "../stack/description.ts";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const javascriptExtensions = new Set([".cjs", ".js", ".jsx", ".mjs"]);
const ignoredDirectories = new Set([".astro", "dist", "dist-cc", "node_modules"]);
const ignoredJavaScriptRoots = new Set(["worker/generated"]);
// Files besides the `*.typecheck.ts` compile contracts that may expect an explained type error.
const expectErrorContractPaths = new Set<string>();
const typePolicyFixtureDirectory = resolve(repositoryRoot, "tooling/type-policy-fixtures");
const lintTypePolicyFixtureDirectory = resolve(typePolicyFixtureDirectory, "lint");

/** One Worker's compatibility settings, with where they are declared. */
export type WorkerCompatibility = Readonly<{
  source: string;
  compatibilityDate: string;
  compatibilityFlags: readonly string[];
}>;

/** What the check covers: the source roots, the generated TypeScript and the Workers' settings. */
export type TypeScriptFoundation = Readonly<{
  maintainedRoots: readonly string[];
  generatedTypeScriptPaths: readonly string[];
  workerCompatibility: () => Promise<readonly WorkerCompatibility[]>;
}>;

/**
 * The compatibility settings of the Workers the stack declares (alchemy.run.ts), as Alchemy plans
 * them on a stage of the check's own, with nothing deployed.
 */
async function stackCompatibility(): Promise<readonly WorkerCompatibility[]> {
  return Object.entries(await describeStack("foundation")).map(([id, worker]) => ({
    source: `alchemy.run.ts (${id})`,
    compatibilityDate: worker.compatibility.date,
    compatibilityFlags: worker.compatibility.flags,
  }));
}

/** The project's own roots, its generated declarations and its Workers' settings. */
export const typeScriptFoundation: TypeScriptFoundation = {
  maintainedRoots: ["src", "worker", "scripts", "tooling", "stack", "tests"],
  generatedTypeScriptPaths: ["worker/generated"],
  workerCompatibility: stackCompatibility,
};

/**
 * The TypeScript projects of what ships, the Lab page and the two Workers, each with the test code
 * it may resolve.
 */
const productionProjects: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["tsconfig.browser.json", new Set<string>()],
  // The build-gated stand-ins: worker/runtimeLocalConfiguration.ts imports them and selects each
  // only on a local build's constant, LOCAL_REALTIME_STAND_IN, LOCAL_GEMINI_LIVE_STAND_IN or
  // LOCAL_CASCADE_STAND_IN. The Realtime stand-in builds on its test driver.
  [
    "worker/tsconfig.runtime.json",
    new Set([
      "worker/providers/openaiRealtime/testing/standInDriver.ts",
      "worker/providers/openaiRealtime/testing/testDriver.ts",
      "worker/providers/geminiLive/testing/standIn.ts",
      "worker/providers/cascade/testing/standIn.ts",
    ]),
  ],
  ["worker/tsconfig.lab.json", new Set<string>()],
]);

/** Test code: test and spec files, the test folders and the test helpers' `testing/` folders. */
const testCodePath = /(?:^|\/)(?:test|tests|testing)\/|\.(?:test|testing|spec|pw)\.[cm]?[jt]sx?$/u;

export async function checkTypeScriptFoundation(foundation: TypeScriptFoundation): Promise<void> {
  await checkNoMaintainedJavaScript(foundation.maintainedRoots);
  await checkConfiguredPathsExist(foundation.maintainedRoots);
  checkProductionProjectsResolveNoTestCode(productionProjects);
  await checkWorkerRuntimeAlignment(await foundation.workerCompatibility());
  await checkTypePolicyFixtures();
  await checkAuthorTypeScriptPolicy(foundation);

  console.log("TypeScript foundation architecture checks passed.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await checkTypeScriptFoundation(typeScriptFoundation);
}

/**
 * Every path a TypeScript project names without a wildcard (`include`, `exclude`, `files`,
 * `references`), and every file the checks list (`expectErrorContractPaths`, `effectEdges`,
 * `effectFreezes`), exists: a stale entry names a file that moved or was deleted.
 */
async function checkConfiguredPathsExist(maintainedRoots: readonly string[]): Promise<void> {
  const missing: string[] = [];

  for (const project of await collectTypeScriptProjects(maintainedRoots)) {
    for (const { key, path } of configuredPaths(project)) {
      if (!existsSync(resolve(repositoryRoot, dirname(project), path))) {
        missing.push(`${project} ${key}: ${path}`);
      }
    }
  }

  for (const path of expectErrorContractPaths) {
    if (!existsSync(resolve(repositoryRoot, path))) {
      missing.push(`tooling/check-typescript-foundation.ts expectErrorContractPaths: ${path}`);
    }
  }

  for (const { file } of effectEdges) {
    if (!existsSync(resolve(repositoryRoot, file))) {
      missing.push(`scripts/check-effect-diagnostics.ts effectEdges: ${file}`);
    }
  }

  for (const { file } of effectFreezes) {
    if (!existsSync(resolve(repositoryRoot, file))) {
      missing.push(`scripts/check-effect-diagnostics.ts effectFreezes: ${file}`);
    }
  }

  assert(
    missing.length === 0,
    `Configured paths must exist; correct or remove each stale entry:\n${formatPaths(missing)}`,
  );
}

/** The TypeScript projects (`tsconfig*.json`) at the checkout's root and in its source roots. */
async function collectTypeScriptProjects(maintainedRoots: readonly string[]): Promise<string[]> {
  const rootProjects = (await readdir(repositoryRoot, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && isTypeScriptProjectPath(entry.name))
    .map((entry) => entry.name);

  const nestedProjects = await Promise.all(
    maintainedRoots.map((root) => collectTypeScriptProjectsIn(resolve(repositoryRoot, root))),
  );

  return [...rootProjects, ...nestedProjects.flat()].sort();
}

async function collectTypeScriptProjectsIn(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths: string[] = [];

  for (const entry of entries) {
    const absolutePath = resolve(directory, entry.name);

    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) {
        paths.push(...(await collectTypeScriptProjectsIn(absolutePath)));
      }

      continue;
    }

    if (entry.isFile() && isTypeScriptProjectPath(entry.name)) {
      paths.push(relative(repositoryRoot, absolutePath));
    }
  }

  return paths;
}

function isTypeScriptProjectPath(name: string): boolean {
  return /^tsconfig(?:\..+)?\.json$/u.test(name);
}

type ConfiguredPath = Readonly<{ key: string; path: string }>;

/** The paths a project names without a wildcard, each relative to the project's folder. */
function configuredPaths(project: string): ConfiguredPath[] {
  const read = ts.readConfigFile(resolve(repositoryRoot, project), (path) => ts.sys.readFile(path));
  const fields: unknown = read.config;

  assert(
    read.error === undefined && typeof fields === "object" && fields !== null,
    `${project} must be a readable TypeScript configuration.`,
  );

  const field = (key: string): unknown[] => {
    const value: unknown = key in fields ? Reflect.get(fields, key) : undefined;

    return Array.isArray(value) ? value : [];
  };

  const paths = (key: string): ConfiguredPath[] =>
    field(key).flatMap((path) => (typeof path === "string" ? [{ key, path }] : []));

  const references = field("references").flatMap((reference) =>
    typeof reference === "object" &&
    reference !== null &&
    "path" in reference &&
    typeof reference.path === "string"
      ? [{ key: "references", path: reference.path }]
      : [],
  );

  return [...paths("include"), ...paths("exclude"), ...paths("files"), ...references].filter(
    ({ path }) => !/[*?[{]/u.test(path),
  );
}

/**
 * What ships typechecks without test code: the program of each production project, its included
 * files and every file they import, holds no test file or test helper but those it may resolve.
 */
function checkProductionProjectsResolveNoTestCode(
  projects: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  const violations: string[] = [];

  for (const [project, allowed] of projects) {
    const resolved = resolvedProjectFiles(project);

    for (const path of resolved) {
      if (testCodePath.test(path) && !allowed.has(path)) {
        violations.push(`${project} resolves ${path}`);
      }
    }

    for (const path of allowed) {
      if (!resolved.includes(path)) {
        violations.push(
          `${project} may resolve ${path}, but no longer does; remove it from the list`,
        );
      }
    }
  }

  assert(
    violations.length === 0,
    `Production TypeScript projects must not resolve test code; exclude it from the project or stop importing it:\n${formatPaths(violations)}`,
  );
}

/** The checkout's files in a project's program: its root files and every file they import. */
function resolvedProjectFiles(project: string): string[] {
  const failures: ts.Diagnostic[] = [];

  const parsed = ts.getParsedCommandLineOfConfigFile(resolve(repositoryRoot, project), undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      failures.push(diagnostic);
    },
  });

  assert(
    parsed !== undefined && failures.length === 0 && parsed.errors.length === 0,
    `${project} must be a readable TypeScript configuration.`,
  );

  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });

  return program
    .getSourceFiles()
    .map((source) => relative(repositoryRoot, source.fileName))
    .filter((path) => !path.startsWith("..") && !path.split("/").includes("node_modules"))
    .sort();
}

async function checkNoMaintainedJavaScript(maintainedRoots: readonly string[]): Promise<void> {
  const actual = (await collectMaintainedJavaScript(maintainedRoots)).sort();

  assert(
    actual.length === 0,
    `Maintained source and executable tooling must use TypeScript instead of JavaScript:\n${formatPaths(actual)}`,
  );
}

async function collectMaintainedJavaScript(maintainedRoots: readonly string[]): Promise<string[]> {
  const rootEntries = await readdir(repositoryRoot, { withFileTypes: true });

  const rootJavaScript = rootEntries
    .filter((entry) => entry.isFile() && hasJavaScriptExtension(entry.name))
    .map((entry) => entry.name);

  const nestedJavaScript = await Promise.all(
    maintainedRoots.map((root) => collectJavaScript(resolve(repositoryRoot, root))),
  );

  return [...rootJavaScript, ...nestedJavaScript.flat()].filter(
    (path) => !isWithinIgnoredRoot(path, ignoredJavaScriptRoots),
  );
}

async function collectJavaScript(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths: string[] = [];

  for (const entry of entries) {
    const absolutePath = resolve(directory, entry.name);

    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) {
        paths.push(...(await collectJavaScript(absolutePath)));
      }

      continue;
    }

    if (entry.isFile() && hasJavaScriptExtension(entry.name)) {
      paths.push(relative(repositoryRoot, absolutePath));
    }
  }

  return paths;
}

async function checkAuthorTypeScriptPolicy(foundation: TypeScriptFoundation): Promise<void> {
  const paths = await collectAuthorTypeScript(foundation);

  const violations = (
    await Promise.all(
      paths.map(async (path) => {
        const contents = await readFile(resolve(repositoryRoot, path), "utf8");

        return findTypePolicyViolations(contents, path);
      }),
    )
  ).flat();

  assert(
    violations.length === 0,
    `Author-written TypeScript violates the no-evasion policy:\n${violations
      .map(({ path, line, message }) => `- ${path}:${line} ${message}`)
      .join("\n")}`,
  );
}

async function collectAuthorTypeScript(foundation: TypeScriptFoundation): Promise<string[]> {
  const rootEntries = await readdir(repositoryRoot, { withFileTypes: true });

  const rootTypeScript = rootEntries
    .filter((entry) => entry.isFile() && isTypeScriptPath(entry.name))
    .map((entry) => entry.name);

  const nestedTypeScript = await Promise.all(
    foundation.maintainedRoots.map((root) => collectTypeScript(resolve(repositoryRoot, root))),
  );

  const generatedTypeScriptPaths = new Set(foundation.generatedTypeScriptPaths);

  return [...rootTypeScript, ...nestedTypeScript.flat()].filter(
    (path) =>
      !isWithinIgnoredRoot(path, generatedTypeScriptPaths) && !isTypePolicyFixturePath(path),
  );
}

async function collectTypeScript(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths: string[] = [];

  for (const entry of entries) {
    const absolutePath = resolve(directory, entry.name);

    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) {
        paths.push(...(await collectTypeScript(absolutePath)));
      }

      continue;
    }

    if (entry.isFile() && isTypeScriptPath(entry.name)) {
      paths.push(relative(repositoryRoot, absolutePath));
    }
  }

  return paths;
}

type TypePolicyViolation = {
  path: string;
  line: number;
  kind: "definite-assignment" | "double-assertion" | "explicit-any" | "non-null" | "suppression";
  message: string;
};

function findTypePolicyViolations(contents: string, path: string): TypePolicyViolation[] {
  const sourceFile = ts.createSourceFile(
    path,
    contents,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const violations: TypePolicyViolation[] = [];

  const addViolation = (node: ts.Node, kind: TypePolicyViolation["kind"], message: string) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    violations.push({ path, line, kind, message });
  };

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      addViolation(node, "explicit-any", "Explicit any is forbidden; start from unknown.");
    }

    if (ts.isNonNullExpression(node)) {
      addViolation(node, "non-null", "Non-null assertions are forbidden; prove the invariant.");
    }

    if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
      node.exclamationToken !== undefined
    ) {
      addViolation(
        node,
        "definite-assignment",
        "Definite-assignment assertions are forbidden; model initialization explicitly.",
      );
    }

    if (isAssertionExpression(node) && isAssertionExpression(unwrapParentheses(node.expression))) {
      addViolation(
        node,
        "double-assertion",
        "Double assertions are forbidden; narrow or adapt the value once.",
      );
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  for (const comment of collectComments(sourceFile)) {
    const directivePattern = /@ts-(ignore|nocheck|expect-error)(?:[ \t]+([^\r\n]*))?/gu;

    for (const directive of comment.text.matchAll(directivePattern)) {
      const directiveName = directive[1];

      if (directiveName === undefined) {
        continue;
      }

      const explanation = directive[2]?.trim() ?? "";

      const allowedExpectError =
        directiveName === "expect-error" &&
        explanation.length > 0 &&
        (path.endsWith(".typecheck.ts") || expectErrorContractPaths.has(path));

      if (!allowedExpectError) {
        const position = comment.pos + (directive.index ?? 0);
        violations.push({
          path,
          line: sourceFile.getLineAndCharacterOfPosition(position).line + 1,
          kind: "suppression",
          message:
            directiveName === "expect-error"
              ? "@ts-expect-error requires an explanation and an intentional compile-contract file."
              : `@ts-${directiveName} is forbidden in author-written TypeScript.`,
        });
      }
    }
  }

  return violations;
}

type SourceComment = {
  pos: number;
  text: string;
};

// Comments are read from the trivia around each parsed token, so template
// literals, regular expressions and JSX text keep their parser context.
function collectComments(sourceFile: ts.SourceFile): SourceComment[] {
  const contents = sourceFile.text;
  const tokens: ts.Node[] = [];

  const collectTokens = (node: ts.Node): void => {
    // JSDoc text stays in the leading trivia of the next token. The end-of-file
    // token's only children are its JSDoc, so it must remain a token.
    const children = node.getChildren(sourceFile).filter((child) => !ts.isJSDoc(child));

    if (children.length === 0) {
      tokens.push(node);

      return;
    }

    for (const child of children) {
      collectTokens(child);
    }
  };

  collectTokens(sourceFile);

  const comments = new Map<number, SourceComment>();

  const addRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
    for (const range of ranges ?? []) {
      comments.set(range.pos, { pos: range.pos, text: contents.slice(range.pos, range.end) });
    }
  };

  tokens.forEach((token, index) => {
    // JSX text has no trivia, and text after a JSX tag is never a comment.
    if (ts.isJsxText(token)) {
      return;
    }

    addRanges(ts.getLeadingCommentRanges(contents, token.pos));

    const next = tokens[index + 1];

    if (next === undefined || !ts.isJsxText(next)) {
      addRanges(ts.getTrailingCommentRanges(contents, token.end));
    }
  });

  return [...comments.values()].sort((left, right) => left.pos - right.pos);
}

async function checkTypePolicyFixtures(): Promise<void> {
  const expectedFixtures = new Map<string, TypePolicyViolation["kind"]>([
    ["definite-assignment.fixture", "definite-assignment"],
    ["directive-after-template.fixture", "suppression"],
    ["double-assertion.fixture", "double-assertion"],
    ["explicit-any.fixture", "explicit-any"],
    ["non-null.fixture", "non-null"],
    ["ts-expect-error.fixture", "suppression"],
    ["ts-ignore.fixture", "suppression"],
    ["ts-nocheck.fixture", "suppression"],
  ]);

  const actualFixtures = (await readdir(typePolicyFixtureDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();

  assert(
    arraysEqual(actualFixtures, [...expectedFixtures.keys()].sort()),
    "Type-policy negative fixtures must exactly cover the forbidden construct manifest.",
  );

  for (const [fixture, expectedKind] of expectedFixtures) {
    const contents = await readFile(resolve(typePolicyFixtureDirectory, fixture), "utf8");

    const violations = findTypePolicyViolations(
      contents,
      `tooling/type-policy-fixtures/${fixture}`,
    );

    assert(
      violations.some(({ kind }) => kind === expectedKind),
      `${fixture} must demonstrate a ${expectedKind} policy failure.`,
    );
  }

  await checkTypeAwareLintFixtures();
}

async function checkTypeAwareLintFixtures(): Promise<void> {
  const expectedFixtures = new Map<string, string>([
    ["floating-promise.lint.ts", "no-floating-promises"],
    ["misused-promise.lint.ts", "no-misused-promises"],
    ["unsafe-argument.lint.ts", "no-unsafe-argument"],
    ["unsafe-assignment.lint.ts", "no-unsafe-assignment"],
    ["unsafe-call.lint.ts", "no-unsafe-call"],
    ["unsafe-construction.lint.ts", "no-unsafe-call"],
    ["unsafe-member-access.lint.ts", "no-unsafe-member-access"],
    ["unsafe-return.lint.ts", "no-unsafe-return"],
    ["unsafe-type-assertion.lint.ts", "no-unsafe-type-assertion"],
  ]);

  const actualFixtures = (await readdir(lintTypePolicyFixtureDirectory))
    .filter((path) => path.endsWith(".ts"))
    .sort();

  assert(
    arraysEqual(actualFixtures, [...expectedFixtures.keys()].sort()),
    "Type-aware lint fixtures must exactly cover the forbidden rule manifest.",
  );

  const fixturePaths = actualFixtures.map((fixture) =>
    resolve(lintTypePolicyFixtureDirectory, fixture),
  );

  const result = await runOxlintForFixtures(fixturePaths);

  assert(
    result.exitCode === 1,
    `Type-aware lint fixtures must fail Oxlint with policy diagnostics (exit ${String(result.exitCode)}):\n${result.output}`,
  );

  const diagnostics = result.output.split("\n");

  for (const [fixture, expectedRule] of expectedFixtures) {
    assert(
      diagnostics.some(
        (diagnostic) =>
          diagnostic.includes(fixture) &&
          diagnostic.includes(`[Error/typescript(${expectedRule})]`),
      ),
      `${fixture} must demonstrate a typescript/${expectedRule} lint failure:\n${result.output}`,
    );
  }
}

type LintProcessResult = {
  exitCode: number | null;
  output: string;
};

/**
 * Lints the fixtures alone with the repository's lint policy, in a directory of their own under
 * the system's temporary directory: a copy of `.oxlintrc.json`, links to `node_modules` and the
 * local plugins in `tools/`, and a TypeScript project for the type-aware rules.
 */
async function runOxlintForFixtures(fixturePaths: readonly string[]): Promise<LintProcessResult> {
  const temporaryFixtureDirectory = await mkdtemp(join(tmpdir(), "type-policy-lint-fixtures-"));
  const fixtureDirectory = join(temporaryFixtureDirectory, "fixtures");

  // Stock oxlint cannot read the policy's effecttsgo plugin; effect-tsgo runs the installed oxlint.
  const effectTsgoCli = resolve(repositoryRoot, "node_modules/@effect/tsgo/dist/effect-tsgo.cjs");

  try {
    await copyFile(
      resolve(repositoryRoot, ".oxlintrc.json"),
      join(temporaryFixtureDirectory, ".oxlintrc.json"),
    );
    await symlink(
      resolve(repositoryRoot, "node_modules"),
      join(temporaryFixtureDirectory, "node_modules"),
      "dir",
    );
    await symlink(
      resolve(repositoryRoot, "tools"),
      join(temporaryFixtureDirectory, "tools"),
      "dir",
    );
    await writeFile(
      join(temporaryFixtureDirectory, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "Bundler",
          noEmit: true,
        },
        include: ["fixtures/*.ts"],
      }),
    );
    await mkdir(fixtureDirectory);
    await Promise.all(
      fixturePaths.map(async (fixturePath) => {
        await writeFile(join(fixtureDirectory, basename(fixturePath)), await readFile(fixturePath));
      }),
    );

    return await new Promise<LintProcessResult>((resolveProcess, rejectProcess) => {
      const child = spawn(
        process.execPath,
        [effectTsgoCli, "oxlint", "--quiet", "--format=unix", "fixtures"],
        {
          cwd: temporaryFixtureDirectory,
        },
      );

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.once("error", rejectProcess);
      child.once("close", (exitCode) => {
        resolveProcess({ exitCode, output: `${stdout}${stderr}` });
      });
    });
  } finally {
    await rm(temporaryFixtureDirectory, { recursive: true, force: true });
  }
}

function isAssertionExpression(node: ts.Node): node is ts.AsExpression | ts.TypeAssertion {
  return ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);
}

function unwrapParentheses(node: ts.Expression): ts.Expression {
  let expression = node;

  while (ts.isParenthesizedExpression(expression)) {
    expression = expression.expression;
  }

  return expression;
}

function isTypeScriptPath(path: string): boolean {
  return path.endsWith(".ts") || path.endsWith(".tsx");
}

function isTypePolicyFixturePath(path: string): boolean {
  return path.startsWith("tooling/type-policy-fixtures/");
}

function isWithinIgnoredRoot(path: string, ignoredRoots: ReadonlySet<string>): boolean {
  return [...ignoredRoots].some(
    (ignoredRoot) => path === ignoredRoot || path.startsWith(`${ignoredRoot}/`),
  );
}

async function checkWorkerRuntimeAlignment(workers: readonly WorkerCompatibility[]): Promise<void> {
  const contracts = workers.map((worker) => ({
    path: worker.source,
    compatibilityDate: worker.compatibilityDate,
    compatibilityFlags: [...worker.compatibilityFlags].sort(),
    // Incoming disconnect notification does not change platform declarations:
    // the pinned workerd generator emits the same body with or without this flag.
    // All other flags remain subject to exact alignment.
    runtimeTypeFlags: worker.compatibilityFlags
      .filter((flag) => flag !== "enable_request_signal")
      .sort(),
  }));

  const expected = contracts[0];

  assert(expected !== undefined, "At least one Worker's compatibility settings are required.");

  for (const contract of contracts.slice(1)) {
    assert(
      contract.compatibilityDate === expected.compatibilityDate &&
        arraysEqual(contract.runtimeTypeFlags, expected.runtimeTypeFlags),
      [
        "All Workers must share compatibility_date and every compatibility flag except enable_request_signal while worker/generated/runtime.d.ts is shared.",
        `${expected.path}: ${expected.compatibilityDate} ${JSON.stringify(expected.compatibilityFlags)}`,
        `${contract.path}: ${contract.compatibilityDate} ${JSON.stringify(contract.compatibilityFlags)}`,
        "Generate a separate runtime declaration per Worker before intentionally diverging the remaining settings.",
      ].join("\n"),
    );
  }
}

function hasJavaScriptExtension(path: string): boolean {
  const extension = path.slice(path.lastIndexOf("."));

  return javascriptExtensions.has(extension);
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function formatPaths(paths: readonly string[]): string {
  return paths.map((path) => `- ${path}`).join("\n");
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}
