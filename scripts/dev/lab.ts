// Runs the checkout's Alchemy stack (alchemy.run.ts) under `alchemy dev` on a local stage, for
// `pnpm dev`, the Lab smoke test and the voice suite: Lab's page is built first, since Lab serves
// its built files (stack/lab.ts), and the stack is ready once Alchemy records its outputs, every
// Worker started.
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { localStageEnvironment, type LocalStageOptions } from "../../stack/environment.ts";
import { stackName } from "../../stack/stages.ts";
import { bin, type OwnedProcesses } from "./processes.ts";

/** Alchemy's command line, which runs the stack of the working directory. */
const alchemyCli = fileURLToPath(new URL("../../node_modules/alchemy/bin/cli.js", import.meta.url));

/** Registers the text modules Lab's Worker imports in every Node process Alchemy starts. */
const textModules = new URL("../../stack/textModules.register.ts", import.meta.url).href;

/** How long the stack may take to start, its first build included. */
const startDeadline = 300_000;

/**
 * The URLs the stack outputs (alchemy.run.ts), from the outputs file Alchemy writes for the stage:
 * Runtime's and Lab's, each a string. Any other output is dropped; nothing here reads one.
 */
export const decodeStackUrls = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ runtime: Schema.String, lab: Schema.String })),
);

export type StackUrls = ReturnType<typeof decodeStackUrls>;

/** The exit code of Alchemy's command line, once it has exited. */
type CliExit = { code?: number };

/** Builds Lab's page into the folder Lab serves, for the page at `origin`, Lab's own. */
export function buildLabPage(owned: OwnedProcesses, origin: string): Promise<void> {
  return owned.run(bin(owned.root, "vite"), ["build", "--mode", "lab"], {
    ...process.env,
    VITE_LAB_WORKER_URL: origin,
  });
}

/**
 * Starts `alchemy dev` on `stage`, with `options` as the stage's configuration
 * (stack/environment.ts), and waits until the stack reports its outputs. Answers its URLs, the
 * command line's exit code, once it exits, and a stop that ends the stack alone. A stack that
 * does not start is stopped.
 */
export async function startStack(
  owned: OwnedProcesses,
  stage: string,
  options: LocalStageOptions,
): Promise<Readonly<{ urls: StackUrls; exited: Promise<number>; stop: () => Promise<void> }>> {
  const env = localStageEnvironment(process.env, owned.root, options);
  env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${textModules}`].filter(Boolean).join(" ");

  const output = join(owned.root, ".alchemy/state", stackName, stage, "__stack_output__.json");
  const started = Date.now();

  const { exited, stop } = owned.startStoppable(
    process.execPath,
    [alchemyCli, "dev", "--stage", stage, "--no-input"],
    env,
  );

  const exit: CliExit = {};
  void exited.then(
    (code) => {
      exit.code = code;
    },
    () => {
      exit.code = 1;
    },
  );

  try {
    while (Date.now() < started + startDeadline) {
      if (exit.code !== undefined)
        throw new Error(`alchemy dev stopped with ${exit.code} before the stack started.`);

      const written = await stat(output).then(
        (metadata) => metadata.mtimeMs >= started,
        () => false,
      );

      if (written) return { urls: decodeStackUrls(await readFile(output, "utf8")), exited, stop };
      await delay(250);
    }

    throw new Error("The stack did not start within 5 minutes.");
  } catch (error) {
    await stop();
    throw error;
  }
}
