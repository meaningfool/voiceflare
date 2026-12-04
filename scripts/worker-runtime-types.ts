// Generates the Workers' shared runtime declarations, `worker/generated/runtime.d.ts`, for the
// compatibility settings the stack gives Runtime (alchemy.run.ts), or with `--check` fails when
// the committed file differs. `wrangler types` reads the settings from a configuration of its
// own, written for the run with nothing but them. The foundation check keeps every Worker that
// shares the file on the same settings (tooling/check-typescript-foundation.ts).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describedWorker, describeStack } from "../stack/description.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const declarations = "worker/generated/runtime.d.ts";
const check = process.argv.includes("--check");

const { compatibility } = describedWorker(await describeStack("types"), "Runtime");
const settings = mkdtempSync(join(tmpdir(), "worker-runtime-types-"));

try {
  const config = join(settings, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      compatibility_date: compatibility.date,
      compatibility_flags: compatibility.flags,
    }),
  );

  const run = spawnSync(
    join(root, "node_modules/.bin/wrangler"),
    ["types", declarations, "--include-env=false", ...(check ? ["--check"] : []), "-c", config],
    {
      cwd: root,
      env: { ...process.env, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
      stdio: "inherit",
    },
  );

  process.exitCode = run.status ?? 1;
} finally {
  rmSync(settings, { recursive: true, force: true });
}
