// The process environment the stack runs under on a local stage: what `pnpm dev`, the harness
// tests and the Lab smoke test pass to Alchemy, and the stage configuration alchemy.run.ts reads
// back from it.
import { join } from "node:path";
import type { GateTestOptions } from "../worker/shared/contracts/gateTestOptions.ts";
import { stageVariables } from "./stageVariables.ts";

export { stageVariables } from "./stageVariables.ts";

/**
 * An utterance the speech-input stand-in recognizes by its length, as Runtime's build constant
 * carries it (`StandInUtterance` in worker/providers/cascade/testing/standIns.ts).
 */
export type StandInUtterance = Readonly<{
  text: string;
  durationSeconds: number;
  segments?: readonly Readonly<{ text: string; startSeconds: number; endSeconds: number }>[];
}>;

/**
 * Runtime's provider keys, each optional; worker/localStageSecrets.test.ts keeps this list equal to
 * the keys the full Runtime's providers declare.
 */
export const runtimeSecretNames = [
  "OPENAI_API_KEY",
  "SONIOX_API_KEY",
  "GRADIUM_API_KEY",
  "CEREBRAS_API_KEY",
] as const;

export type RuntimeSecretName = (typeof runtimeSecretNames)[number];

/** The asset directory Lab serves, and the script that builds it. */
export const stackAssets = { directory: "dist/lab/client", build: "build" } as const;

export type LocalStageOptions = Readonly<{
  /** Build Runtime with the Cascade stand-ins, which call no provider. */
  cascadeStandIns: boolean;
  /**
   * The utterances the speech-input stand-in recognizes by their length, such as a test's
   * recorded answers.
   */
  cascadeStandInUtterances?: readonly StandInUtterance[];
  /** The voice Gate's test options (#1059), which only a test's Runtime has. */
  gate?: GateTestOptions;
  /** The port Lab must listen on, when its origin is fixed before starting. */
  labPort?: number;
  /** The provider keys the stage binds; the harness and the smoke test bind none. */
  secrets?: Readonly<Partial<Record<RuntimeSecretName, string>>>;
}>;

/** The process environment of Alchemy's command line on a local stage. */
export interface LocalStageEnvironment {
  [name: string]: string | undefined;
}

/**
 * Runtime's build constants on a local stage (worker/runtimeLocalConfiguration.ts), each as the
 * JavaScript expression the bundler substitutes.
 */
export type RuntimeDefines = Readonly<{
  LOCAL_CASCADE_STAND_INS?: "true";
  LOCAL_CASCADE_STAND_IN_UTTERANCES?: string;
  LOCAL_GATE_NO_TOOLS?: "true";
  LOCAL_GATE_SUPPLIED_NEXT_QUESTION?: "true";
}>;

type Writable<T> = { -readonly [K in keyof T]: T[K] };

const localSecrets = new Set<string>(runtimeSecretNames);
const stageVariableNames = new Set<string>(Object.values(stageVariables));

/**
 * `environment` without any Cloudflare credential, so a local stage cannot reach the account,
 * and without any provider key, page variable or stage setting of its own, so the stage binds
 * only what `options` gives it. Alchemy's telemetry is off and its registry of local Workers is
 * inside the checkout's `.alchemy`.
 */
export function localStageEnvironment(
  environment: NodeJS.ProcessEnv,
  checkout: string,
  options: LocalStageOptions,
): LocalStageEnvironment {
  const withheld = (name: string) =>
    name.startsWith("CLOUDFLARE_") ||
    name.startsWith("CF_") ||
    name.startsWith("VITE_") ||
    localSecrets.has(name) ||
    stageVariableNames.has(name);

  const local: LocalStageEnvironment = {};

  for (const [name, value] of Object.entries(environment)) if (!withheld(name)) local[name] = value;

  local.DO_NOT_TRACK = "1";
  local.XDG_STATE_HOME = join(checkout, ".alchemy/xdg-state");

  if (options.cascadeStandIns) {
    local[stageVariables.cascadeStandIns] = "true";

    if (options.cascadeStandInUtterances !== undefined)
      local[stageVariables.cascadeStandInUtterances] = JSON.stringify(
        options.cascadeStandInUtterances,
      );
  }

  if (options.gate?.noTools === true) local[stageVariables.gateNoTools] = "true";

  if (options.gate?.suppliedNextQuestion === true)
    local[stageVariables.gateSuppliedNextQuestion] = "true";

  if (options.labPort !== undefined) local[stageVariables.labPort] = String(options.labPort);

  for (const [name, value] of Object.entries(options.secrets ?? {}))
    if (localSecrets.has(name) && value !== undefined && value !== "") local[name] = value;

  return local;
}

/**
 * Runtime's build constants for a local stage's configuration (worker/runtimeLocalConfiguration.ts),
 * each as the JavaScript expression the bundler substitutes. `pnpm dev` defines none.
 */
export function runtimeDefines(
  configuration: Readonly<{
    cascadeStandIns: boolean;
    cascadeStandInUtterances?: readonly StandInUtterance[] | undefined;
    gate?: GateTestOptions;
  }>,
): RuntimeDefines {
  const defines: Writable<RuntimeDefines> = {};

  if (configuration.cascadeStandIns) {
    defines.LOCAL_CASCADE_STAND_INS = "true";

    if (configuration.cascadeStandInUtterances !== undefined)
      defines.LOCAL_CASCADE_STAND_IN_UTTERANCES = JSON.stringify(
        configuration.cascadeStandInUtterances,
      );
  }

  if (configuration.gate?.noTools === true) defines.LOCAL_GATE_NO_TOOLS = "true";

  if (configuration.gate?.suppliedNextQuestion === true)
    defines.LOCAL_GATE_SUPPLIED_NEXT_QUESTION = "true";

  return defines;
}
