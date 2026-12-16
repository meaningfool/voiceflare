// Runs before each harness test file. The stack reads its local configuration from this
// process's environment, and the harness's sidecar inherits it: no Cloudflare credential and no
// provider key reaches either, so nothing can reach Cloudflare or a paid provider. Telemetry is
// off, the registry of local Workers is this checkout's own, and Runtime builds with the stand-ins
// at OpenAI's, Google's and Cascade's providers' edges, which read no key, with a placeholder bound
// for each key their executions need (stack/environment.ts), and Lab and Runtime with
// a startup budget of seconds rather than 30 s. `pnpm dev` and the live voice suite select neither, and run on the
// providers' APIs with the full budget; the Lab smoke test selects the Gemini Live stand-in alone.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { localStageEnvironment } from "./environment.ts";
import { harnessStartupBudgetMs } from "./harnessStartupBudget.ts";

const checkout = fileURLToPath(new URL("..", import.meta.url));

/** The asset directory Lab serves (stack/lab.ts), and the script that builds it. */
const stackAssets = { directory: "dist/lab/client", build: "build" } as const;

// `pnpm check` builds them first, with `pnpm build`.
if (!existsSync(join(checkout, stackAssets.directory)))
  throw new Error(`Lab serves its built page: run pnpm ${stackAssets.build} first.`);

const environment = localStageEnvironment(process.env, checkout, {
  realtimeStandIn: true,
  geminiLiveStandIn: true,
  cascadeStandIn: true,
  startupBudgetMs: harnessStartupBudgetMs,
});

for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];

Object.assign(process.env, environment);
