// The stack harness's process environment (stack/vitest.config.ts), applied when this module loads:
// in Vitest's own process, by the global setup that starts the shared stage
// (stack/harness.globalSetup.ts), and in each test worker, as a setup file, before its test file
// loads. The stack reads its local configuration from this process's environment, and the
// harness's sidecar inherits it: no Cloudflare credential and no provider key reaches either, so
// nothing can reach Cloudflare or a paid provider. Telemetry is off, the registry of local Workers
// is this checkout's own, and Runtime builds with the stand-ins at OpenAI's, Google's and Cascade's
// providers' edges, which read no key, with a placeholder bound for each key their executions need
// (stack/environment.ts), Lab and Runtime with a startup budget of seconds rather than 30 s, and
// Lab without its page's built files, so that no `pnpm build` comes first. `pnpm dev` and the live
// voice suite select none of these, and run on the providers' APIs with the full budget and the
// page; the Lab smoke test selects the Gemini Live stand-in alone, and serves the page.
import { fileURLToPath } from "node:url";
import { localStageEnvironment } from "./environment.ts";
import { harnessStartupBudgetMs } from "./harnessStartupBudget.ts";

const checkout = fileURLToPath(new URL("..", import.meta.url));

const environment = localStageEnvironment(process.env, checkout, {
  realtimeStandIn: true,
  geminiLiveStandIn: true,
  cascadeStandIn: true,
  startupBudgetMs: harnessStartupBudgetMs,
  labWithoutPage: true,
});

for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];

Object.assign(process.env, environment);
