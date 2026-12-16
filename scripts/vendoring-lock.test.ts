import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateLock,
  isVendored,
  lockFileName,
  lockText,
  treeHash,
  vendoredPaths,
  verifyFolder,
  type VendoringLock,
} from "./vendoring-lock.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = join(root, "scripts/vendoring-lock.ts");
const commit = "0123456789abcdef0123456789abcdef01234567";

/** Test code, as the lint policy names it, and what voiceflare never vendors. */
const notVendored =
  /(?:^|\/)testing\/|\.(?:test|spec|testing)\.|\.typecheck\.ts$|^(?:worker\/lab\/|src\/apps\/lab\/|stack\/|tests\/|docs\/)/u;

const temporary: string[] = [];

/** A new empty folder, removed after the test. */
function folder(): string {
  const created = mkdtempSync(join(tmpdir(), "voiceflare-vendoring-"));
  temporary.push(created);
  return created;
}

afterEach(() => {
  for (const created of temporary.splice(0)) rmSync(created, { recursive: true, force: true });
});

/** Writes `text` at `file` under `base`, with its folders. */
function write(base: string, file: string, text: string): void {
  mkdirSync(dirname(join(base, file)), { recursive: true });
  writeFileSync(join(base, file), text);
}

/** Mirrors a lock's files from the checkout `source` into a new folder, with the lock at its root. */
function mirror(source: string, lock: VendoringLock): string {
  const vendored = join(folder(), "vendor/voiceflare");

  for (const file of Object.keys(lock.files)) {
    mkdirSync(dirname(join(vendored, file)), { recursive: true });
    copyFileSync(join(source, file), join(vendored, file));
  }

  writeFileSync(join(vendored, lockFileName), lockText(lock));
  return vendored;
}

/** Runs the verifier on `vendored` as CI runs it, with its exit code and what it printed. */
function verifyCommand(vendored: string, ...args: string[]) {
  const run = spawnSync(process.execPath, [script, "verify", vendored, ...args], {
    encoding: "utf8",
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

/**
 * The files Runtime's production project, `worker/tsconfig.runtime.json`, includes: what a
 * deployed Runtime builds from (`pnpm architecture:check` holds it to no test code).
 */
function runtimeProjectFiles(): string[] {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    join(root, "worker/tsconfig.runtime.json"),
    undefined,
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined },
  );

  return (parsed?.fileNames ?? [])
    .map((file) => relative(root, file).split("\\").join("/"))
    .toSorted();
}

/** Each relative import of `files`, as `<file> -> <the file it names>`. */
function relativeImports(files: readonly string[]): string[] {
  return files.flatMap((file) =>
    [...readFileSync(join(root, file), "utf8").matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/gu)]
      .map(([, specifier = ""]) => specifier.split("?", 1)[0] ?? specifier)
      .map((specifier) => `${file} -> ${posix.join(posix.dirname(file), specifier)}`),
  );
}

describe("the vendoring lock of voiceflare's checkout", () => {
  const lock = generateLock(root, commit);
  const files = Object.keys(lock.files);

  it("records the commit, the vendored paths and the tree hash of every vendored file", () => {
    expect(lock.commit).toBe(commit);
    expect(lock.paths).toEqual(vendoredPaths);
    expect(lock.treeHash).toBe(treeHash(lock.files));
    expect(files).toEqual(files.toSorted());
    expect(files.every(isVendored)).toBe(true);
  });

  it("vendors no test code, Lab, stack, tests or documentation", () => {
    expect(files.filter((file) => notVendored.test(file))).toEqual([]);
    expect(files).not.toContain("worker/runtime/cloudflareWorkersTestShim.ts");
    expect(files).not.toContain("worker/runtime.dev.ts");
    expect(files).not.toContain("worker/runtimeLocalConfiguration.ts");
  });

  it("vendors exactly the Worker modules Runtime's production project builds", () => {
    const built = runtimeProjectFiles().filter(
      (file) =>
        file.startsWith("worker/") &&
        file !== "worker/generated/runtime.d.ts" &&
        !file.endsWith(".typecheck.ts"),
    );

    expect(built.length).toBeGreaterThan(100);
    expect(files.filter((file) => file.startsWith("worker/"))).toEqual(built);
  });

  it("vendors the public browser client and the core's lint plugin", () => {
    expect(files).toContain("src/browser/clientContract.ts");
    expect(files).toContain("src/browser/wsMediaSession.ts");
    expect(files).toContain("tools/oxlint/runtime-core/index.ts");
    expect(
      files.filter((file) => file.startsWith("src/") && !file.startsWith("src/browser/")),
    ).toEqual([]);
  });

  it("holds every file its vendored files import", () => {
    const imports = relativeImports(files);
    const vendored = new Set(files);

    expect(imports.length).toBeGreaterThan(100);
    expect(imports.filter((found) => !vendored.has(found.split(" -> ")[1] ?? ""))).toEqual([]);
  });

  it("is written the same way each time", () => {
    expect(lockText(generateLock(root, commit))).toBe(lockText(lock));
    expect(lockText(lock).endsWith("}\n")).toBe(true);
  });
});

describe("the verification of a vendored folder", () => {
  const lock = generateLock(root, commit);

  it("passes on a folder that mirrors its lock", () => {
    const vendored = mirror(root, lock);

    expect(verifyFolder(vendored)).toEqual({
      lock,
      treeHashMatches: true,
      drift: { edited: [], added: [], removed: [] },
    });

    const run = verifyCommand(vendored);
    expect(run.status).toBe(0);
    expect(run.output).toContain(`matches its lock: ${Object.keys(lock.files).length} files`);
  });

  it("refuses a command line it does not take", () => {
    const run = verifyCommand(mirror(root, lock), "--lok", "voiceflare.lock.json");

    expect(run.status).toBe(2);
    expect(run.output).toContain("Unknown option --lok.");
  });

  it("passes with the lock kept outside the folder", () => {
    const vendored = mirror(root, lock);
    const lockFile = join(folder(), lockFileName);
    copyFileSync(join(vendored, lockFileName), lockFile);
    unlinkSync(join(vendored, lockFileName));

    expect(verifyCommand(vendored, "--lock", lockFile).status).toBe(0);
  });

  it("fails on an edited file", () => {
    const vendored = mirror(root, lock);
    appendFileSync(join(vendored, "worker/runtime-core/catalog.ts"), "// local fix\n");

    expect(verifyFolder(vendored).drift).toEqual({
      edited: ["worker/runtime-core/catalog.ts"],
      added: [],
      removed: [],
    });
  });

  it("fails on an added file, a test included", () => {
    const vendored = mirror(root, lock);
    write(vendored, "worker/runtime-core/host/patch.ts", "export const patch = 1;\n");
    write(vendored, "worker/runtime-core/run/pass.test.ts", "export {};\n");

    expect(verifyFolder(vendored).drift).toEqual({
      edited: [],
      added: ["worker/runtime-core/host/patch.ts", "worker/runtime-core/run/pass.test.ts"],
      removed: [],
    });
  });

  it("fails on a removed file", () => {
    const vendored = mirror(root, lock);
    unlinkSync(join(vendored, "src/browser/pcm.ts"));

    expect(verifyFolder(vendored).drift).toEqual({
      edited: [],
      added: [],
      removed: ["src/browser/pcm.ts"],
    });
  });

  // One run of the command for the three kinds of drift: each run starts Node and loads Effect.
  it("exits with 1 as CI runs it, listing each edited, added and removed file", () => {
    const vendored = mirror(root, lock);
    appendFileSync(join(vendored, "worker/runtime-core/catalog.ts"), "// local fix\n");
    write(vendored, "worker/runtime-core/run/pass.test.ts", "export {};\n");
    unlinkSync(join(vendored, "src/browser/pcm.ts"));

    const run = verifyCommand(vendored);
    expect(run.status).toBe(1);
    expect(run.output).toContain("edited:  worker/runtime-core/catalog.ts");
    expect(run.output).toContain("added:   worker/runtime-core/run/pass.test.ts");
    expect(run.output).toContain("removed: src/browser/pcm.ts");
  });

  it("fails on a symbolic link, which could point outside the folder", () => {
    const vendored = mirror(root, lock);
    symlinkSync(join(root, "worker/lab"), join(vendored, "worker/lab"));

    const run = verifyCommand(vendored);
    expect(run.status).toBe(1);
    expect(run.output).toContain("worker/lab is not a plain file.");
  });

  it("fails when the lock's files no longer give its tree hash", () => {
    const vendored = mirror(root, lock);
    const edited = "worker/runtime-core/catalog.ts";
    appendFileSync(join(vendored, edited), "// local fix\n");
    // A local edit hashed into the lock's files leaves its tree hash behind.
    const rehashed = createHash("sha256")
      .update(readFileSync(join(vendored, edited)))
      .digest("hex");
    writeFileSync(
      join(vendored, lockFileName),
      lockText({ ...lock, files: { ...lock.files, [edited]: rehashed } }),
    );

    const verified = verifyFolder(vendored);
    expect(verified.drift).toEqual({ edited: [], added: [], removed: [] });
    expect(verified.treeHashMatches).toBe(false);
    expect(verifyCommand(vendored).status).toBe(1);
  });
});

describe("the generation of a lock", () => {
  /** A checkout holding each vendored path, test code beside it, and Lab and the stack. */
  function checkout(): string {
    const source = folder();

    for (const entry of vendoredPaths)
      write(source, entry.endsWith("/") ? `${entry}module.ts` : entry, `// ${entry}\n`);

    for (const file of [
      "worker/runtime-core/run/pass.test.ts",
      "worker/runtime-core/run/simulation.testing.ts",
      "worker/runtime-core/run/histories.typecheck.ts",
      "worker/providers/openaiRealtime/testing/standInDriver.ts",
      "worker/runtime/cloudflareWorkersTestShim.ts",
      "worker/runtime/boundedCaller.worker.testing.ts",
      "src/browser/testing/page.ts",
      "worker/runtime.dev.ts",
      "worker/runtimeLocalConfiguration.ts",
      "worker/lab/labApi.ts",
      "worker/labWorker.ts",
      "src/apps/lab/InterviewLab.tsx",
      "stack/lab.ts",
      "tests/voice/run.ts",
      "docs/invariants.md",
    ])
      write(source, file, `// ${file}\n`);

    return source;
  }

  it("selects the vendored paths' production files and nothing else", () => {
    expect(Object.keys(generateLock(checkout(), commit).files)).toEqual(
      vendoredPaths.map((entry) => (entry.endsWith("/") ? `${entry}module.ts` : entry)).toSorted(),
    );
  });

  it("takes the commit of a clean git checkout, and refuses vendored files that differ from it", () => {
    const source = checkout();
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", source, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
        { encoding: "utf8" },
      ).trim();

    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "checkout");

    expect(generateLock(source).commit).toBe(git("rev-parse", "HEAD"));

    // Lab is not vendored: a change there leaves the lock to the commit.
    appendFileSync(join(source, "worker/lab/labApi.ts"), "// changed\n");
    expect(generateLock(source).commit).toBe(git("rev-parse", "HEAD"));

    write(source, "worker/runtime-core/extra.ts", "// untracked\n");
    expect(() => generateLock(source)).toThrow("worker/runtime-core/extra.ts");
  });
});
