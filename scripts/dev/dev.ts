import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { devStage } from "../../stack/stages.ts";
import { buildLabPage, startStack } from "./lab.ts";
import { OwnedProcesses, runOwning, waitForWorker } from "./processes.ts";
import {
  askKey,
  devVarsFile,
  hiddenAnswers,
  keyStatus,
  providerKeyNames,
  readDevVars,
  savedKeys,
  withKeys,
  writeDevVars,
} from "./providerKeys.ts";

// `pnpm dev [--port <port>] [--allow-origin <origin>]`: asks for each provider key not yet saved,
// builds Lab's page and runs the stack, Runtime and Lab, under `alchemy dev` on the `local` stage
// until Ctrl-C (alchemy.run.ts). Everything runs on this machine; nothing is deployed. Lab listens
// on port 8795 unless `--port` names another, and answers only its own page, and the pages of the
// one other local origin `--allow-origin` names (worker/lab/labAccess.ts).
const root = fileURLToPath(new URL("../../", import.meta.url));

const { values: options } = parseArgs({
  options: { port: { type: "string" }, "allow-origin": { type: "string" } },
});

const port = options.port === undefined ? 8795 : Number(options.port);
const allowedOrigin = options["allow-origin"];
const usage = "Usage: pnpm dev [--port <port>] [--allow-origin <http://localhost:<port>>]";

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(usage);
  process.exit(2);
}

/** Whether `origin` is a loopback origin, written as its URL's origin. */
const isLocalOrigin = (origin: string) =>
  URL.canParse(origin) &&
  new URL(origin).origin === origin &&
  ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);

if (allowedOrigin !== undefined && !isLocalOrigin(allowedOrigin)) {
  console.error(`${usage}\n--allow-origin takes a local origin, such as http://localhost:5173.`);
  process.exit(2);
}

const names = providerKeyNames;
let text = readDevVars(root);
const saved = savedKeys(text, names);
const missing = names.filter((name) => !saved.has(name));

if (missing.length > 0) {
  console.log(
    `Runtime reads these provider keys from ${devVarsFile}. Each is optional: the Lab offers the ` +
      "combinations whose keys are set.\nType or paste a key, or press Enter to skip it. Input is " +
      "hidden. pnpm keys changes the keys later.",
  );
  const answers = hiddenAnswers();
  const typed = new Map<string, string>();

  for (const name of missing) {
    const answer = await askKey(answers, `${name}: `);

    if (answer === null) break;
    typed.set(name, answer === "-" ? "" : answer);
  }

  answers.close();

  if (typed.size > 0) {
    text = withKeys(text, typed);
    writeDevVars(root, text);
  }
}

const keys = savedKeys(text, names);

console.log(`Provider keys in ${devVarsFile}:\n${keyStatus(names, keys)}\n`);

const owned = new OwnedProcesses(root);

runOwning(owned, async () => {
  console.log("Building the Lab page.");
  await buildLabPage(owned, `http://localhost:${port}`);
  console.log("Starting Runtime and Lab with alchemy dev.");

  // Runtime takes its keys from `.dev.vars` alone: the stage's environment holds no key of the
  // shell's (stack/environment.ts).
  const { urls, exited } = await startStack(owned, devStage, {
    realtimeStandIn: false,
    labPort: port,
    ...(allowedOrigin === undefined ? {} : { labAllowedOrigin: allowedOrigin }),
    secrets: Object.fromEntries(keys),
  });

  await waitForWorker(urls.lab, "lab", exited);
  console.log(`\nLab: ${urls.lab}\nRuntime: ${urls.runtime}\nCtrl-C stops Runtime and Lab.\n`);

  return exited;
});
