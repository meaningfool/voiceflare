// The process environment the stack runs under on a local stage: what `pnpm dev`, the harness
// tests and the Lab smoke test pass to Alchemy, and the stage configuration alchemy.run.ts reads
// back from it.
import { join } from "node:path";
import type { GateTestOptions } from "../worker/shared/contracts/gateTestOptions.ts";
import { stageVariables } from "./stageVariables.ts";

export { stageVariables } from "./stageVariables.ts";

/**
 * Runtime's provider keys, each optional; worker/localStageSecrets.test.ts keeps this list equal to
 * the keys the full Runtime's providers declare.
 */
export const runtimeSecretNames = [
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "SONIOX_API_KEY",
  "CEREBRAS_API_KEY",
  "GRADIUM_API_KEY",
  "TYPESAFE_API_KEY",
] as const;

type RuntimeSecretName = (typeof runtimeSecretNames)[number];

/** The stand-ins a local stage may build Runtime with, as `LocalStageOptions` names them. */
const standInOptions = ["realtimeStandIn", "geminiLiveStandIn", "cascadeStandIn"] as const;

type StandInOption = (typeof standInOptions)[number];

/**
 * The provider keys each stand-in's execution needs, which a stage that selects the stand-in binds
 * as placeholders: a stand-in reads no key, but Runtime reports and starts its execution only with
 * its providers' keys held, as on the providers. Cascade's are every provider of each of its parts.
 */
const standInKeys: Readonly<Record<StandInOption, readonly RuntimeSecretName[]>> = {
  realtimeStandIn: ["OPENAI_API_KEY"],
  geminiLiveStandIn: ["GEMINI_API_KEY"],
  cascadeStandIn: [
    "SONIOX_API_KEY",
    "CEREBRAS_API_KEY",
    "GRADIUM_API_KEY",
    "OPENAI_API_KEY",
    "TYPESAFE_API_KEY",
  ],
};

/** A placeholder provider key: not empty, so Runtime holds it, and no provider's real key. */
const standInPlaceholderKey = "local-stand-in-placeholder";

export type LocalStageOptions = Readonly<{
  /**
   * Build Runtime with the Realtime stand-in at OpenAI's edge, which reads no key and calls no
   * provider (worker/providers/openaiRealtime/testing/standInDriver.ts), and bind a placeholder for
   * OpenAI's key. Only the stack's harness tests set it (stack/harness.setup.ts).
   */
  realtimeStandIn: boolean;
  /**
   * Build Runtime with the Gemini Live stand-in at Google's edge, which reads no key and calls no
   * provider (worker/providers/geminiLive/testing/standIn.ts), and bind a placeholder for Google's
   * key. Only the stack's harness tests and the Lab smoke test set it.
   */
  geminiLiveStandIn?: boolean;
  /**
   * Build Runtime with the Cascade stand-in at its providers' edge, whichever each part's settings
   * name, which reads no key, calls no provider and hears one built-in turn
   * (worker/providers/cascade/testing/standIn.ts), and bind a placeholder for each of its providers'
   * keys. Only the stack's harness tests set it.
   */
  cascadeStandIn?: boolean;
  /** The voice Gate's test options (#1059), which only a test's Runtime has. */
  gate?: GateTestOptions;
  /**
   * A startup budget shorter than the full 30 s, for Lab and Runtime alike
   * (worker/shared/contracts/runtimeLifecyclePolicy.ts). Only the stack's harness tests set it
   * (stack/harness.setup.ts), so that a Run that never goes live reaches its startup deadline in
   * seconds.
   */
  startupBudgetMs?: number;
  /** The port Lab must listen on, when its origin is fixed before starting. */
  labPort?: number;
  /**
   * One extra local origin whose pages Lab answers besides its own (`pnpm dev --allow-origin`),
   * such as another local server's page; Lab ignores one that is not a loopback origin.
   */
  labAllowedOrigin?: string;
  /**
   * Start Lab without its page's built files (`dist/lab/client`): its HTTP API and its binding to
   * Runtime alone, so that the stage starts with no `pnpm build` first. Only the stack's harness
   * tests set it (stack/harness.setup.ts); `pnpm dev` and the Lab smoke test serve the page, which
   * they build first.
   */
  labWithoutPage?: boolean;
  /**
   * The provider keys the stage binds; the harness and the smoke test bind none. A stand-in's keys
   * that these leave out are bound as placeholders (`standInPlaceholderKey`).
   */
  secrets?: Readonly<Partial<Record<RuntimeSecretName, string>>>;
}>;

/** The process environment of Alchemy's command line on a local stage. */
export interface LocalStageEnvironment {
  [name: string]: string | undefined;
}

/**
 * The startup budget's build constant on a local stage, for Lab and Runtime alike
 * (worker/shared/contracts/runtimeLifecyclePolicy.ts), as the JavaScript expression the bundler
 * substitutes.
 */
type StartupBudgetDefines = Readonly<{ LOCAL_STARTUP_BUDGET_MS?: `${number}` }>;

/**
 * Runtime's build constants on a local stage (worker/runtimeLocalConfiguration.ts), each as the
 * JavaScript expression the bundler substitutes, and the startup budget's.
 */
export type RuntimeDefines = StartupBudgetDefines &
  Readonly<{
    LOCAL_REALTIME_STAND_IN?: "true";
    LOCAL_GEMINI_LIVE_STAND_IN?: "true";
    LOCAL_CASCADE_STAND_IN?: "true";
    LOCAL_GATE_NO_TOOLS?: "true";
  }>;

type Writable<T> = { -readonly [K in keyof T]: T[K] };

const localSecrets = new Set<string>(runtimeSecretNames);
const stageVariableNames = new Set<string>(Object.values(stageVariables));

/**
 * `environment` without any Cloudflare credential, so a local stage cannot reach the account,
 * and without any provider key, page variable or stage setting of its own, so the stage binds
 * only what `options` gives it: the keys of `secrets`, and a placeholder for each key of a selected
 * stand-in's execution that they leave out. Alchemy's telemetry is off and its registry of local
 * Workers is inside the checkout's `.alchemy`.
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

  if (options.realtimeStandIn) local[stageVariables.realtimeStandIn] = "true";

  if (options.geminiLiveStandIn === true) local[stageVariables.geminiLiveStandIn] = "true";

  if (options.cascadeStandIn === true) local[stageVariables.cascadeStandIn] = "true";

  if (options.gate?.noTools === true) local[stageVariables.gateNoTools] = "true";

  if (options.labPort !== undefined) local[stageVariables.labPort] = String(options.labPort);

  if (options.labAllowedOrigin !== undefined)
    local[stageVariables.labAllowedOrigin] = options.labAllowedOrigin;

  if (options.labWithoutPage === true) local[stageVariables.labWithoutPage] = "true";

  if (options.startupBudgetMs !== undefined)
    local[stageVariables.startupBudgetMs] = String(options.startupBudgetMs);

  for (const option of standInOptions)
    if (options[option] === true)
      for (const name of standInKeys[option]) local[name] = standInPlaceholderKey;

  for (const [name, value] of Object.entries(options.secrets ?? {}))
    if (localSecrets.has(name) && value !== undefined && value !== "") local[name] = value;

  return local;
}

/**
 * The startup budget's build constant for a local stage's configuration, which Lab's and Runtime's
 * builds both take. `pnpm dev` defines none, and keeps the full budget.
 */
export function startupBudgetDefines(
  configuration: Readonly<{ startupBudgetMs?: number | undefined }>,
): StartupBudgetDefines {
  return configuration.startupBudgetMs === undefined
    ? {}
    : { LOCAL_STARTUP_BUDGET_MS: `${configuration.startupBudgetMs}` };
}

/**
 * Runtime's build constants for a local stage's configuration (worker/runtimeLocalConfiguration.ts),
 * each as the JavaScript expression the bundler substitutes, and the startup budget's. `pnpm dev`
 * defines none.
 */
export function runtimeDefines(
  configuration: Readonly<{
    realtimeStandIn: boolean;
    geminiLiveStandIn?: boolean;
    cascadeStandIn?: boolean;
    gate?: GateTestOptions;
    startupBudgetMs?: number | undefined;
  }>,
): RuntimeDefines {
  const defines: Writable<RuntimeDefines> = { ...startupBudgetDefines(configuration) };

  if (configuration.realtimeStandIn) defines.LOCAL_REALTIME_STAND_IN = "true";

  if (configuration.geminiLiveStandIn === true) defines.LOCAL_GEMINI_LIVE_STAND_IN = "true";

  if (configuration.cascadeStandIn === true) defines.LOCAL_CASCADE_STAND_IN = "true";

  if (configuration.gate?.noTools === true) defines.LOCAL_GATE_NO_TOOLS = "true";

  return defines;
}
