// `pnpm test:lab-smoke`: builds Lab's page, runs the stack (alchemy.run.ts) under `alchemy dev` on
// a stage of its own as `pnpm dev` runs it, with no stand-in and no provider key, and runs the Lab
// smoke test (./lab-smoke.pw.ts) against it in Chromium. Nothing reaches a provider or Cloudflare: the
// stage's environment holds no provider key and no Cloudflare credential (stack/environment.ts).
// Arguments go to Playwright.
import { fileURLToPath } from "node:url";
import { buildLabPage, startStack } from "../../scripts/dev/lab.ts";
import { bin, OwnedProcesses, runOwning, waitForWorker } from "../../scripts/dev/processes.ts";
import { freePort } from "../freePort.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const owned = new OwnedProcesses(root);

runOwning(owned, async () => {
  const labPort = await freePort();
  await buildLabPage(owned, `http://localhost:${labPort}`);

  const { urls, exited } = await startStack(owned, "lab-smoke", {
    realtimeStandIn: false,
    labPort,
  });

  await waitForWorker(urls.lab, "lab", exited);

  return owned.start(
    bin(root, "playwright"),
    ["test", "--config", "tests/lab-smoke/playwright.config.ts", ...process.argv.slice(2)],
    { ...process.env, TEST_LAB_ORIGIN: urls.lab },
  );
});
