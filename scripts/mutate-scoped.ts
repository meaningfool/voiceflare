// `pnpm test:mutate:scoped`: scoped mutation testing with Stryker (stryker.config.json). It is
// opt-in and keyless, and never part of `pnpm check`, the commit hook or the Checks workflow.
//
// It mutates two fixed targets and nothing else, each in its own Stryker run against its own fixed
// test files, and stops a run that passes its five-minute wall-clock cap. Each run's reports go to
// reports/mutation/<target>.json and .html, which git ignores, and Stryker's sandbox to
// .stryker-tmp/, which git also ignores. Name a target to run it alone:
// `pnpm test:mutate:scoped lifecycle`.
//
// Two settings of stryker.config.json, which JSON cannot comment, work around the toolchain:
// `tsconfigFile` names no file, so that Stryker skips rewriting tsconfig paths through
// TypeScript's JavaScript API, which TypeScript 7 lacks (no tsconfig here points outside the
// checkout); `plugins` names the Vitest runner by its path, which pnpm keeps out of Stryker's own
// plugin folder. The spike that set this up, and its results, are in
// docs/research/spike-stryker-2026-12-07.md.
import { spawn } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface Target {
  readonly name: string;
  readonly mutate: readonly string[];
  readonly testFiles: readonly string[];
}

const targets: readonly Target[] = [
  {
    name: "checks",
    mutate: ["tests/voice/checks.ts"],
    testFiles: ["tests/voice/checks.test.ts"],
  },
  {
    name: "lifecycle",
    mutate: ["worker/runtime-core/lifecycle/*.ts", "!worker/runtime-core/lifecycle/*.test.ts"],
    testFiles: [
      "worker/runtime-core/lifecycle/*.test.ts",
      "worker/runtime-core/run/histories.test.ts",
    ],
  },
];

const capMs = 5 * 60_000;
const root = fileURLToPath(new URL("..", import.meta.url));
const reports = join(root, "reports/mutation");

const requested = process.argv.slice(2);
const unknown = requested.filter((name) => !targets.some((target) => target.name === name));
if (unknown.length > 0) {
  throw new Error(
    `Unknown target ${unknown.join(", ")}; the targets are ${targets.map((target) => target.name).join(", ")}.`,
  );
}

const selected =
  requested.length === 0 ? targets : targets.filter((target) => requested.includes(target.name));
const results: string[] = [];
let failed = false;
let interrupted = false;

for (const target of selected) {
  const { code, capped, elapsedMs } = await runStryker(target);
  const seconds = (elapsedMs / 1000).toFixed(1);

  if (interrupted) {
    failed = true;
    results.push(`${target.name}: interrupted after ${seconds} s`);
    break;
  }

  if (capped) {
    failed = true;
    results.push(`${target.name}: stopped at the ${capMs / 60_000}-minute cap (${seconds} s)`);
    continue;
  }

  for (const extension of ["json", "html"]) {
    const report = join(reports, `mutation.${extension}`);
    if (existsSync(report)) renameSync(report, join(reports, `${target.name}.${extension}`));
  }

  failed ||= code !== 0;
  results.push(`${target.name}: Stryker exited ${code} after ${seconds} s`);
}

console.log(`\nScoped mutation testing\n${results.map((line) => `- ${line}`).join("\n")}`);
process.exitCode = failed ? 1 : 0;

/**
 * Runs Stryker on one target, and kills it with its workers when it passes the cap, or on Ctrl-C,
 * which then also stops the targets after it.
 */
function runStryker(target: Target): Promise<{ code: number; capped: boolean; elapsedMs: number }> {
  const startedAt = performance.now();
  const stryker = spawn(
    join(root, "node_modules/.bin/stryker"),
    [
      "run",
      "stryker.config.json",
      "--mutate",
      target.mutate.join(","),
      "--testFiles",
      target.testFiles.join(","),
    ],
    { cwd: root, stdio: "inherit", detached: true },
  );
  let capped = false;
  const killGroup = () => {
    if (stryker.pid !== undefined) process.kill(-stryker.pid, "SIGKILL");
  };
  const interrupt = () => {
    interrupted = true;
    killGroup();
  };
  const cap = setTimeout(() => {
    capped = true;
    killGroup();
  }, capMs);
  process.once("SIGINT", interrupt);

  return new Promise((resolve) => {
    stryker.once("exit", (code) => {
      clearTimeout(cap);
      process.removeListener("SIGINT", interrupt);
      resolve({ code: code ?? 1, capped, elapsedMs: performance.now() - startedAt });
    });
  });
}
