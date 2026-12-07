// `pnpm lint:semantic`: an opt-in, advisory lint of the TypeScript files a branch changes, with the
// plain-English rules of `.oxlintrc.semantic.json`, which TypeSafe Jev answers through
// oxlint-plugin-jev. Every file it lints is a paid request, so it needs `TYPESAFE_API_KEY` and is
// never part of `pnpm check`, the commit hook or the Checks workflow.
//
// With no argument it lints the `.ts` and `.tsx` files changed since the merge base with
// `origin/main`: committed, staged, unstaged and untracked. `--base <ref>` names another base.
// Files given as arguments are linted instead; directories are refused, so that it never lints
// the whole repository. With nothing to lint, it asks Jev nothing.
//
// The plugin stays silent outside CI when it cannot reach Jev, which would read as a clean run.
// The child oxlint therefore runs with `CI` set: with the configuration's `ci: "fail"`, a missing
// key, a timeout or an API error fails the run.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const configuration = ".oxlintrc.semantic.json";
const linted = /\.tsx?$/u;

function git(...args: string[]): string[] {
  const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.trim()}`);
  return run.stdout.split("\n").filter((line) => line.length > 0);
}

/** The `.ts` and `.tsx` files changed since the merge base with `base`, untracked ones included. */
function changedFiles(base: string): string[] {
  const [mergeBase] = git("merge-base", "HEAD", base);
  if (mergeBase === undefined) throw new Error(`no merge base with ${base}`);
  const changed = [
    ...git("diff", "--name-only", "--diff-filter=ACMR", mergeBase),
    ...git("ls-files", "--others", "--exclude-standard"),
  ];
  return [...new Set(changed)].filter((file) => linted.test(file) && existsSync(join(root, file)));
}

function filesToLint(args: readonly string[]): readonly string[] {
  const baseAt = args.indexOf("--base");
  const base = baseAt === -1 ? "origin/main" : args[baseAt + 1];
  if (base === undefined) throw new Error("--base needs a ref");
  const given = baseAt === -1 ? args : args.toSpliced(baseAt, 2);
  if (given.length === 0) return changedFiles(base);
  for (const file of given) {
    if (!existsSync(file) || !statSync(file).isFile()) {
      throw new Error(`${file} is not a file: lint:semantic lints files, never a directory`);
    }
  }
  return given.map((file) => resolve(file));
}

const files = filesToLint(process.argv.slice(2));

if (files.length === 0) {
  console.log("lint:semantic: no changed TypeScript file to lint.");
} else if ((process.env.TYPESAFE_API_KEY ?? "").trim() === "") {
  console.error("lint:semantic needs TYPESAFE_API_KEY: every file it lints is a paid Jev request.");
  process.exitCode = 1;
} else {
  const run = spawnSync(join(root, "node_modules/.bin/oxlint"), ["-c", configuration, ...files], {
    cwd: root,
    env: { ...process.env, CI: process.env.CI || "1" },
    stdio: "inherit",
  });
  process.exitCode = run.status ?? 1;
}
