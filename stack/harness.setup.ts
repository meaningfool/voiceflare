// Runs before each harness test file. The stack reads its local configuration from this
// process's environment, and the harness's sidecar inherits it: no Cloudflare credential and no
// provider key reaches either, so nothing can reach Cloudflare or a paid provider. Telemetry is
// off, the registry of local Workers is this checkout's own, and Runtime builds with the Realtime
// stand-in at OpenAI's edge, which needs no key. No other caller selects it: `pnpm dev`, the Lab
// smoke test and the live voice suite run Runtime on OpenAI's Realtime API.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { localStageEnvironment, stackAssets } from "./environment.ts";

const checkout = fileURLToPath(new URL("..", import.meta.url));

// `pnpm check` builds them first, with `pnpm build`.
if (!existsSync(join(checkout, stackAssets.directory)))
  throw new Error(`Lab serves its built page: run pnpm ${stackAssets.build} first.`);

const environment = localStageEnvironment(process.env, checkout, { realtimeStandIn: true });

for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];

Object.assign(process.env, environment);
