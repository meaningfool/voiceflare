// `pnpm knip:check`: Knip's findings, on the whole repository and on what ships alone, are exactly
// the frozen ones of tooling/knip-baseline.json. A new finding fails, and so does a frozen one that
// no longer holds: remove it from the baseline. `--print` prints the current findings in the
// baseline's form instead.
import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { Schema } from "effect";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const configurationPath = "knip.jsonc";
const baselinePath = "tooling/knip-baseline.json";
const knipCli = resolve(repositoryRoot, "node_modules/knip/bin/knip.js");
const scratchDirectory = resolve(repositoryRoot, "node_modules/.cache/voiceflare-knip");

/**
 * What knip.jsonc may set: the entries and project files, the plugins' configuration, and the
 * dependencies only a tool runs. Nothing that hides a finding (the other `ignore*` settings,
 * `tags`, `rules`, `exclude`, `ignoreExportsUsedInFile`) belongs there: a finding is fixed or
 * frozen in the baseline.
 */
const KnipConfiguration = Schema.Struct({
  $schema: Schema.optional(Schema.String),
  entry: Schema.Array(Schema.String),
  project: Schema.Array(Schema.String),
  playwright: Schema.optional(Schema.Boolean),
  vitest: Schema.optional(Schema.Struct({ config: Schema.Array(Schema.String) })),
  oxlint: Schema.optional(Schema.Struct({ config: Schema.Array(Schema.String) })),
  ignoreDependencies: Schema.optional(Schema.Array(Schema.String)),
});

type KnipConfiguration = typeof KnipConfiguration.Type;

const decodeConfiguration = Schema.decodeUnknownSync(KnipConfiguration, {
  onExcessProperty: "error",
});

/** The JSDoc tags with which Knip leaves an export out of its findings. */
const hidingTags = /@(?:public|beta|alias|internal)\b/u;

/** The folders Knip's project files are in, besides the checkout's root. */
const sourceRoots = ["src", "worker", "scripts", "tooling", "tools", "stack", "tests"];
const ignoredDirectories = new Set(["node_modules", "dist", "generated", "type-policy-fixtures"]);

/**
 * How a finding is frozen:
 * - `unused`: nothing uses it, on the whole repository (`knip`);
 * - `usedOnlyInOwnFile`: an export only its own module uses;
 * - `usedOnlyByTests`: unused in what ships (`knip --production`), and used only by tests, their
 *   helpers or tooling.
 */
const categories = ["unused", "usedOnlyInOwnFile", "usedOnlyByTests"] as const;

type Category = (typeof categories)[number];

/** One finding: its category, Knip's issue type, the file and the symbol (a file has none). */
type Finding = Readonly<{ category: Category; type: string; file: string; symbol: string }>;

const KnipItem = Schema.Struct({ name: Schema.String, namespace: Schema.optional(Schema.String) });

type KnipItem = typeof KnipItem.Type;

/** A row of Knip's JSON report: its file, and the findings in it by issue type. */
const KnipReport = Schema.Struct({
  issues: Schema.Array(
    Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Array(Schema.Union([KnipItem, Schema.Array(KnipItem)]))]),
    ),
  ),
});

const decodeKnipReport = Schema.decodeUnknownSync(Schema.fromJsonString(KnipReport));

/** Each file's symbols, by Knip's issue type; a file finding lists no symbol. */
const FindingsByType = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.Array(Schema.String)),
);

/** The baseline: the frozen findings, by category. */
const Baseline = Schema.Struct({
  unused: FindingsByType,
  usedOnlyInOwnFile: FindingsByType,
  usedOnlyByTests: FindingsByType,
});

type Baseline = typeof Baseline.Type;

const decodeBaseline = Schema.decodeUnknownSync(Schema.fromJsonString(Baseline), {
  onExcessProperty: "error",
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configuration = await readConfiguration();

  await checkNoHidingTags();

  const findings = await currentFindings(configuration);

  if (process.argv.includes("--print")) {
    console.log(JSON.stringify(baselineOf(findings), null, 2));
  } else {
    checkBaseline(
      findings,
      decodeBaseline(await readFile(resolve(repositoryRoot, baselinePath), "utf8")),
    );
  }
}

async function readConfiguration(): Promise<KnipConfiguration> {
  const text = await readFile(resolve(repositoryRoot, configurationPath), "utf8");
  const parsed = ts.parseConfigFileTextToJson(configurationPath, text);

  assert(parsed.error === undefined, `${configurationPath} must be valid JSON with comments.`);
  const config: unknown = parsed.config;

  try {
    return decodeConfiguration(config);
  } catch (error) {
    throw new Error(
      `${configurationPath} may set only the entries, the project files, the plugins and the ` +
        `dependencies only a tool runs. Fix a finding, or freeze it in ${baselinePath}, rather ` +
        `than hide it.\n${String(error)}`,
    );
  }
}

/** No source hides an export from Knip with a JSDoc tag. */
async function checkNoHidingTags() {
  const files = [
    ...(await readdir(repositoryRoot, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && isSourcePath(entry.name))
      .map((entry) => entry.name),
    ...(
      await Promise.all(sourceRoots.map((root) => sourceFiles(resolve(repositoryRoot, root))))
    ).flat(),
  ];

  const tagged: string[] = [];

  for (const file of files) {
    const text = await readFile(resolve(repositoryRoot, file), "utf8");

    for (const comment of text.match(/\/\*\*[\s\S]*?\*\//gu) ?? []) {
      const tag = hidingTags.exec(comment);

      if (tag !== null) tagged.push(`${file}: ${tag[0]}`);
    }
  }

  assert(
    tagged.length === 0,
    `These JSDoc tags hide exports from Knip; fix the finding or freeze it in ${baselinePath}:\n${formatLines(tagged)}`,
  );
}

async function sourceFiles(directory: string): Promise<string[]> {
  const paths: string[] = [];

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);

    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) paths.push(...(await sourceFiles(path)));
    } else if (entry.isFile() && isSourcePath(entry.name)) {
      paths.push(relative(repositoryRoot, path));
    }
  }

  return paths;
}

function isSourcePath(path: string): boolean {
  return /\.(?:[cm]?[jt]s|tsx)$/u.test(path);
}

/**
 * Knip's findings on the whole repository, sorted into categories: a second run that counts an
 * export's uses within its own module tells `usedOnlyInOwnFile` apart, and the production run adds
 * what only tests use.
 */
async function currentFindings(configuration: KnipConfiguration): Promise<Finding[]> {
  await mkdir(scratchDirectory, { recursive: true });
  const inOwnFileConfiguration = resolve(scratchDirectory, "knip.in-own-file.json");
  const { $schema: _schema, ...settings } = configuration;

  await writeFile(
    inOwnFileConfiguration,
    JSON.stringify({ ...settings, ignoreExportsUsedInFile: true }),
  );

  const [repository, ownFileUsesCounted, production] = await Promise.all([
    knip([]),
    knip(["--config", relative(repositoryRoot, inOwnFileConfiguration)]),
    knip(["--production"]),
  ]);

  const key = ({ type, file, symbol }: Omit<Finding, "category">) => `${type}\t${file}\t${symbol}`;
  const unusedEvenInOwnFile = new Set(ownFileUsesCounted.map(key));
  const onRepository = new Set(repository.map(key));

  return [
    ...repository.map((finding): Finding => ({
      ...finding,
      category: unusedEvenInOwnFile.has(key(finding)) ? "unused" : "usedOnlyInOwnFile",
    })),
    ...production
      .filter((finding) => !onRepository.has(key(finding)))
      .map((finding): Finding => ({ ...finding, category: "usedOnlyByTests" })),
  ];
}

/** One Knip run's findings, each with its issue type, file and symbol. */
async function knip(options: readonly string[]): Promise<Omit<Finding, "category">[]> {
  const { exitCode, stdout, stderr } = await run(process.execPath, [
    knipCli,
    ...options,
    "--reporter",
    "json",
    "--no-config-hints",
    "--no-progress",
  ]);

  // Knip exits 1 when it finds anything; any other exit, or a message, is the run's own failure.
  assert(
    (exitCode === 0 || exitCode === 1) && stderr.trim() === "",
    `knip ${options.join(" ")} failed (exit ${String(exitCode)}):\n${stderr}${stdout}`,
  );

  return decodeKnipReport(stdout).issues.flatMap((row) => {
    const file = row.file;

    assert(typeof file === "string", "Each row of Knip's report names its file.");

    return Object.entries(row).flatMap(([type, entries]) =>
      typeof entries === "string" || type === "owners"
        ? []
        : entries.map((entry) => ({
            type,
            file,
            symbol: type === "files" ? "" : symbolOf(entry),
          })),
    );
  });
}

/** A finding's symbol: its name, within its namespace; a group of duplicates joins its names. */
function symbolOf(entry: KnipItem | readonly KnipItem[]): string {
  if (isGroup(entry)) return entry.map(symbolOf).join("|");

  return entry.namespace === undefined ? entry.name : `${entry.namespace}.${entry.name}`;
}

function isGroup(entry: KnipItem | readonly KnipItem[]): entry is readonly KnipItem[] {
  return Array.isArray(entry);
}

/** The findings in the baseline's form, sorted so that the file reads as a stable ledger. */
function baselineOf(findings: readonly Finding[]): Baseline {
  const byCategory = (category: Category) => {
    const types: Record<string, Record<string, string[]>> = {};

    for (const { type, file, symbol } of findings
      .filter((finding) => finding.category === category)
      .sort(compare)) {
      const files = (types[type] ??= {});
      const symbols = (files[file] ??= []);

      if (symbol !== "") symbols.push(symbol);
    }

    return types;
  };

  return {
    unused: byCategory("unused"),
    usedOnlyInOwnFile: byCategory("usedOnlyInOwnFile"),
    usedOnlyByTests: byCategory("usedOnlyByTests"),
  };
}

function compare(left: Finding, right: Finding): number {
  return (
    left.type.localeCompare(right.type) ||
    left.file.localeCompare(right.file) ||
    left.symbol.localeCompare(right.symbol)
  );
}

function findingsOf(baseline: Baseline): Finding[] {
  return categories.flatMap((category) =>
    Object.entries(baseline[category]).flatMap(([type, files]) =>
      Object.entries(files).flatMap(([file, symbols]): Finding[] =>
        type === "files"
          ? [{ category, type, file, symbol: "" }]
          : symbols.map((symbol) => ({ category, type, file, symbol })),
      ),
    ),
  );
}

function checkBaseline(findings: readonly Finding[], baseline: Baseline) {
  const describe = ({ category, type, file, symbol }: Finding) =>
    `${category} ${type}: ${file}${symbol === "" ? "" : ` ${symbol}`}`;

  const current = new Set(findings.map(describe));
  const frozen = new Set(findingsOf(baseline).map(describe));
  const added = [...current].filter((finding) => !frozen.has(finding)).sort();
  const stale = [...frozen].filter((finding) => !current.has(finding)).sort();

  assert(
    added.length === 0 && stale.length === 0,
    [
      added.length === 0
        ? ""
        : `New Knip findings: remove the dead code or the export, or use it.\n${formatLines(added)}`,
      stale.length === 0
        ? ""
        : `Frozen Knip findings that no longer hold: remove them from ${baselinePath}.\n${formatLines(stale)}`,
    ]
      .filter((part) => part !== "")
      .join("\n"),
  );

  const counts = categories.map((category) => {
    const ofCategory = findings.filter((finding) => finding.category === category);

    const byType = [...new Set(ofCategory.map(({ type }) => type))]
      .sort()
      .map((type) => `${ofCategory.filter((finding) => finding.type === type).length} ${type}`);

    return `${category}: ${byType.length === 0 ? "none" : byType.join(", ")}`;
  });

  console.log(`Knip's findings are exactly the frozen ones (${counts.join("; ")}).`);
}

function formatLines(lines: readonly string[]): string {
  return lines.map((line) => `- ${line}`).join("\n");
}

type ProcessResult = Readonly<{ exitCode: number | null; stdout: string; stderr: string }>;

function run(command: string, args: readonly string[]): Promise<ProcessResult> {
  return new Promise((resolveProcess, rejectProcess) => {
    const child = spawn(command, args, { cwd: repositoryRoot });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", rejectProcess);
    child.once("close", (exitCode) => resolveProcess({ exitCode, stdout, stderr }));
  });
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}
