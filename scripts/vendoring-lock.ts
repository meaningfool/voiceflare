/**
 * The vendoring lock: what an application mirrors of voiceflare, read-only, into a folder of its
 * own, and the check that the folder still holds exactly that (docs/operations/vendoring.md).
 *
 *   node scripts/vendoring-lock.ts generate [--source <checkout>] [--commit <sha>] [--out <file>]
 *   node scripts/vendoring-lock.ts verify <folder> [--lock <file>]
 *
 * `generate` selects the vendored files of a voiceflare checkout and writes their
 * `voiceflare.lock.json`; `verify` fails when a vendored folder has a file edited, added or
 * removed since. Node's own modules do the hashing and the file walk, and Effect Schema decodes
 * the lock: no command-line package.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";

/**
 * What an application vendors, from the root of a voiceflare checkout: Runtime's production
 * modules (the core, the media session, the providers' clients, Runtime's own modules and the
 * shared contracts, and the standalone host, controller and Worker modules, `worker/runtime.ts`
 * the standalone entry), the public browser client and the core's lint plugin. A path ending in
 * `/` is a folder and everything in it. Lab (`worker/lab/`, `src/apps/lab/`), the stack, the
 * tests and the documentation are not vendored, nor Runtime's local entry and configuration
 * (`worker/runtime.dev.ts`, `worker/runtime.local.ts`, `worker/runtimeLocalConfiguration.ts`).
 */
export const vendoredPaths = [
  "src/browser/",
  "tools/oxlint/runtime-core/",
  "worker/media/",
  "worker/providers/",
  "worker/runtime-core/",
  "worker/runtime/",
  "worker/runtime.ts",
  "worker/runtimeApplicationDelivery.ts",
  "worker/runtimeController.ts",
  "worker/runtimeHost.ts",
  "worker/runtimeHostDelivery.ts",
  "worker/runtimeRunMethods.ts",
  "worker/runtimeWorker.ts",
  "worker/shared/",
] as const;

/** Test-only modules whose names do not say so: the Node stand-in for `cloudflare:workers`. */
const testOnlyModules: ReadonlySet<string> = new Set([
  "worker/runtime/cloudflareWorkersTestShim.ts",
]);

/**
 * Test code, which no vendored folder holds: test and spec files, `*.testing.*` helpers,
 * `*.typecheck.ts` contracts, `testing/` folders and test folders, as the lint policy names them.
 */
const isTestCode = (file: string) => {
  const name = path.posix.basename(file);

  return (
    file.split("/").some((folder) => ["testing", "test", "tests"].includes(folder)) ||
    /\.(?:test|spec|testing)\./u.test(name) ||
    name.endsWith(".typecheck.ts") ||
    testOnlyModules.has(file)
  );
};

/** Whether `file`, by its path from the checkout's root, is vendored. */
export const isVendored = (file: string) =>
  !isTestCode(file) &&
  vendoredPaths.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry));

/** The lock's file name, at the root of a vendored folder unless `--lock` names another. */
export const lockFileName = "voiceflare.lock.json";

const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

/** `voiceflare.lock.json`: what one vendored folder holds, and of which voiceflare commit. */
const VendoringLock = Schema.Struct({
  format: Schema.Literal("voiceflare-lock/1"),
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
  paths: Schema.Array(Schema.String),
  treeHash: Sha256,
  files: Schema.Record(Schema.String, Sha256),
});

export type VendoringLock = typeof VendoringLock.Type;

const decodeLock = Schema.decodeUnknownSync(Schema.fromJsonString(VendoringLock), {
  onExcessProperty: "error",
});

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * The tree hash: SHA-256 over one line per file, sorted by path, of the SHA-256 of its exact
 * bytes, two spaces and its path from the folder's root, each ending in a newline. It is
 * `LC_ALL=C sort`ed `sha256sum` output, hashed once more.
 */
export function treeHash(files: VendoringLock["files"]): string {
  return sha256(
    Object.keys(files)
      .toSorted()
      .map((file) => `${files[file] ?? ""}  ${file}\n`)
      .join(""),
  );
}

/**
 * Every file under `root`, or under its folder or file `within`, by its `/`-separated path from
 * `root`, that `keep` keeps, with the SHA-256 of its bytes. A symbolic link or anything else that
 * is not a plain file is refused: a vendored folder holds files alone, and a link could point
 * outside it.
 */
function hashedFiles(
  root: string,
  keep: (file: string) => boolean,
  within = "",
): Record<string, string> {
  const start = path.join(root, within);
  const entries = lstatSync(start).isDirectory()
    ? readdirSync(start, { recursive: true, encoding: "utf8" }).map((entry) =>
        path.join(within, entry),
      )
    : [within];
  const files: Array<readonly [string, string]> = [];

  for (const entry of entries.toSorted()) {
    const file = entry.split(path.sep).join("/");
    const status = lstatSync(path.join(root, entry));

    if (status.isDirectory() || !keep(file)) continue;
    if (!status.isFile()) throw new Error(`${file} is not a plain file.`);
    if (/[\n\r]/u.test(file)) throw new Error(`${JSON.stringify(file)} has a line break.`);
    files.push([file, sha256(readFileSync(path.join(root, entry)))]);
  }

  return Object.fromEntries(files);
}

/**
 * The commit a checkout is at, refusing one whose vendored paths hold anything else than it:
 * a changed file, or one git does not track, ignored ones included.
 */
function checkoutCommit(source: string): string {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  const changed = git(
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignored",
    "--",
    ...vendoredPaths,
  );

  if (changed !== "")
    throw new Error(`The checkout's vendored files differ from its commit:\n${changed}`);

  return git("rev-parse", "HEAD");
}

/**
 * The lock of a voiceflare checkout's vendored files. The commit is the checkout's, read with
 * git, unless `commit` names it.
 */
export function generateLock(source: string, commit?: string): VendoringLock {
  const files = Object.fromEntries(
    vendoredPaths
      .flatMap((entry) => Object.entries(hashedFiles(source, isVendored, entry)))
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );

  return {
    format: "voiceflare-lock/1",
    commit: commit ?? checkoutCommit(source),
    paths: [...vendoredPaths],
    treeHash: treeHash(files),
    files,
  };
}

/** The lock as it is written: two-space JSON, its files sorted by path, ending in a newline. */
export const lockText = (lock: VendoringLock) => `${JSON.stringify(lock, null, 2)}\n`;

/** What a vendored folder holds that its lock does not, or lacks: each file by its path. */
type Drift = Readonly<{
  edited: readonly string[];
  added: readonly string[];
  removed: readonly string[];
}>;

/**
 * Checks `folder` against its lock (`voiceflare.lock.json` at its root unless `lockFile` names
 * another): the files it holds, the lock file aside, must be exactly the lock's, byte for byte,
 * and the lock's tree hash must be its files'.
 */
export function verifyFolder(
  folder: string,
  lockFile = path.join(folder, lockFileName),
): Readonly<{ lock: VendoringLock; drift: Drift; treeHashMatches: boolean }> {
  const lock = decodeLock(readFileSync(lockFile, "utf8"));
  const ownLock = path.relative(folder, lockFile).split(path.sep).join("/");
  const held = new Map(Object.entries(hashedFiles(folder, (file) => file !== ownLock)));
  const locked = new Map(Object.entries(lock.files));
  const heldFiles = [...held.keys()];

  return {
    lock,
    treeHashMatches: treeHash(lock.files) === lock.treeHash,
    drift: {
      edited: heldFiles.filter((file) => locked.has(file) && locked.get(file) !== held.get(file)),
      added: heldFiles.filter((file) => !locked.has(file)),
      removed: [...locked.keys()].filter((file) => !held.has(file)).toSorted(),
    },
  };
}

/** A command line the script does not take. */
class UsageError extends Error {}

/**
 * The command's positional arguments and `--name value` options, refusing an option it does not
 * take or one without its value.
 */
function parsed(args: readonly string[], names: readonly string[]) {
  const positional: string[] = [];
  const options = new Map<string, string>();

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";

    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }

    const value = args[index + 1];
    if (!names.includes(arg.slice(2))) throw new UsageError(`Unknown option ${arg}.`);
    if (value === undefined || value.startsWith("--"))
      throw new UsageError(`${arg} needs a value.`);
    options.set(arg.slice(2), value);
    index += 1;
  }

  return { positional, options };
}

/** Runs the command `args` names; returns the exit code. */
function main(args: readonly string[]): number {
  const [command, ...rest] = args;

  if (command === "generate") {
    const { positional, options } = parsed(rest, ["source", "commit", "out"]);
    if (positional.length > 0) throw new UsageError(`Unexpected argument ${positional.join(" ")}.`);

    const lock = generateLock(path.resolve(options.get("source") ?? "."), options.get("commit"));
    const out = options.get("out");

    if (out === undefined) process.stdout.write(lockText(lock));
    else writeFileSync(out, lockText(lock));

    console.error(
      `Locked ${Object.keys(lock.files).length} vendored files of ${lock.commit}: tree hash ${lock.treeHash}.`,
    );
    return 0;
  }

  if (command === "verify") {
    const { positional, options } = parsed(rest, ["lock"]);
    const [folder, ...extra] = positional;
    if (folder === undefined || extra.length > 0) throw new UsageError("verify takes one folder.");

    const { lock, drift, treeHashMatches } = verifyFolder(
      folder,
      options.get("lock") ?? path.join(folder, lockFileName),
    );
    const problems = [
      ...(treeHashMatches ? [] : [`The lock's tree hash is not its files' (${lock.treeHash}).`]),
      ...drift.edited.map((file) => `edited:  ${file}`),
      ...drift.added.map((file) => `added:   ${file}`),
      ...drift.removed.map((file) => `removed: ${file}`),
    ];

    if (problems.length > 0) {
      console.error(
        `${folder} does not match its lock (voiceflare ${lock.commit}). A vendored folder is ` +
          "read-only: change voiceflare and mirror it again.\n" +
          problems.join("\n"),
      );
      return 1;
    }

    console.log(
      `${folder} matches its lock: ${Object.keys(lock.files).length} files of voiceflare ` +
        `${lock.commit}, tree hash ${lock.treeHash}.`,
    );
    return 0;
  }

  throw new UsageError(`Unknown command ${command ?? "(none)"}.`);
}

const usage =
  "Usage: node scripts/vendoring-lock.ts generate [--source <checkout>] [--commit <sha>] " +
  "[--out <file>]\n       node scripts/vendoring-lock.ts verify <folder> [--lock <file>]";

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    // A refusal, an unreadable lock or a folder that holds more than files fails as a mismatch;
    // a command line the script does not take, with its usage.
    const message = error instanceof Error ? error.message : String(error);
    console.error(error instanceof UsageError ? `${message}\n${usage}` : message);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
