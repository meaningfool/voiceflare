import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { afterAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

/**
 * The lint policy's frozen exceptions: code that broke a rule when the rule became an error, kept
 * as it is until its triage (#38) and allowed only in its own file by an override of
 * `.oxlintrc.json`. Each lists how many times its file breaks the rule. A frozen file that breaks
 * the rule more often fails, and so does one that no longer breaks it: remove its override and
 * its entry here.
 */
const frozen: readonly Readonly<{ rule: string; file: string; hits: number }>[] = [
  { rule: "no-unused-vars", file: "worker/lab/labDeliveries.ts", hits: 1 },
];

const lintConfiguration = Schema.Struct({
  overrides: Schema.Array(
    Schema.Struct({
      files: Schema.Array(Schema.String),
      rules: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
});

const policy = Schema.decodeSync(Schema.fromJsonString(lintConfiguration))(
  readFileSync(join(root, ".oxlintrc.json"), "utf8"),
);

const temporary: string[] = [];

afterAll(async () => {
  await Promise.all(temporary.map((path) => rm(path, { recursive: true, force: true })));
});

/** The diagnostics of `rule` alone, as an error, in `file`. */
async function hitsOf(rule: string, file: string): Promise<number> {
  const directory = await mkdtemp(join(tmpdir(), "voiceflare-lint-freeze-"));
  temporary.push(directory);
  const configuration = join(directory, "oxlintrc.json");

  await writeFile(configuration, JSON.stringify({ plugins: [], rules: { [rule]: "error" } }));

  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      join(root, "node_modules/.bin/oxlint"),
      ["--format=unix", `--config=${configuration}`, file],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"], timeout: 60000 },
    );

    let text = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
    child.on("error", reject);
    child.on("close", () => resolve(text));
  });

  return output.split("\n").filter((line) => line.includes(`(${rule})]`)).length;
}

describe("the lint policy's frozen exceptions", () => {
  it("are the only overrides that configure a frozen rule", () => {
    const configured = policy.overrides.flatMap(({ files, rules }) =>
      Object.keys(rules ?? {})
        .filter((rule) => frozen.some((entry) => entry.rule === rule))
        .map((rule) => ({ rule, files })),
    );

    expect(configured).toEqual(frozen.map(({ rule, file }) => ({ rule, files: [file] })));
  });

  it.each(frozen)(
    "$file still breaks $rule exactly $hits time(s)",
    async ({ rule, file, hits }) => {
      expect(await hitsOf(rule, file)).toBe(hits);
    },
  );
});
