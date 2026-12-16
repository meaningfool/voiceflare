// What the stack declares on a stage, as Alchemy plans it under `alchemy dev` or for a deploy: each
// resource's type, and each Worker's name, entry module, compatibility, build constants, bindings,
// exposure and asset routing. Checks and tests outside the stack's TypeScript project read it here:
// `stack/describe.ts` plans the stack in a process of its own, with no credential and no secret,
// and prints this description. Nothing is deployed.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath, URL as NodeUrl } from "node:url";
import * as Schema from "effect/Schema";
import {
  localStageEnvironment,
  type LocalStageEnvironment,
  type LocalStageOptions,
} from "./environment.ts";

/**
 * One binding a Worker declares, by Cloudflare's binding type (`d1`, `service`,
 * `durable_object_namespace`, `plain_text`, `secret_text`, `assets` and others). A secret's value
 * is never described.
 */
export const DescribedBinding = Schema.Struct({
  type: Schema.String,
  /** A service binding's Worker, by its name. */
  worker: Schema.optional(Schema.String),
  /** A service binding's named entrypoint. */
  entrypoint: Schema.optional(Schema.String),
  /** A Durable Object binding's class. */
  className: Schema.optional(Schema.String),
  /** A D1 binding's database, by its name. */
  database: Schema.optional(Schema.String),
  /** A plain variable's value. */
  text: Schema.optional(Schema.String),
});

export type DescribedBinding = typeof DescribedBinding.Type;

export const DescribedWorker = Schema.Struct({
  name: Schema.String,
  /** The entry module, relative to the checkout. */
  main: Schema.String,
  /** The compatibility the stack declares for the Worker. */
  compatibility: Schema.Struct({ date: Schema.String, flags: Schema.Array(Schema.String) }),
  /** The build constants its bundle is built with, each the expression the bundler substitutes. */
  defines: Schema.Record(Schema.String, Schema.String),
  workersDev: Schema.optional(Schema.Boolean),
  /** The hostnames of its custom domains, and the patterns of its zone routes. */
  domains: Schema.Array(Schema.String),
  routes: Schema.Array(Schema.String),
  /**
   * The built assets it serves: the directory relative to the checkout, their routing, and the
   * `_headers` rules Cloudflare applies as it serves them.
   */
  assets: Schema.optional(
    Schema.Struct({
      directory: Schema.String,
      notFoundHandling: Schema.optional(Schema.String),
      runWorkerFirst: Schema.optional(Schema.Array(Schema.String)),
      headers: Schema.optional(Schema.String),
    }),
  ),
  bindings: Schema.Record(Schema.String, DescribedBinding),
});

export type DescribedWorker = typeof DescribedWorker.Type;

/**
 * What the stack declares on a stage: every resource's type (`Cloudflare.Worker`,
 * `Cloudflare.D1Database` and the others), and each Worker, by its logical id (`Runtime`, `Lab`).
 */
export const StackDescription = Schema.Struct({
  resources: Schema.Record(Schema.String, Schema.String),
  workers: Schema.Record(Schema.String, DescribedWorker),
});

export type StackDescription = typeof StackDescription.Type;

/**
 * The stages `stack/describe.ts` plans, in order: each stage's name, whether it is planned as a
 * deploy plans it, and the process environment it is planned under.
 */
export const StageRequests = Schema.Array(
  Schema.Struct({
    stage: Schema.String,
    deploy: Schema.Boolean,
    environment: Schema.Record(Schema.String, Schema.String),
  }),
);

/** A stage as `stack/describe.ts` planned it: its description, or why Alchemy refused to plan it. */
const PlannedStage = Schema.Union([
  Schema.Struct({ described: StackDescription }),
  Schema.Struct({ refused: Schema.String }),
]);

export type PlannedStage = typeof PlannedStage.Type;

const decodePlanned = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(PlannedStage)));

const checkout = fileURLToPath(new NodeUrl("..", import.meta.url));

/**
 * How a description plans the stack: as `alchemy dev` does, or as a deploy does, with the
 * variables its environment sets, such as `VOICEFLARE_RUNTIME_JURISDICTION` (worker/runtime.ts).
 */
export type PlanMode =
  | Readonly<{ kind: "dev" }>
  | Readonly<{ kind: "deploy"; variables?: Readonly<Record<string, string>> }>;

/**
 * A stage to describe: its name, the configuration it is planned with, as `pnpm dev` would start
 * it, and whether it is planned as `alchemy dev` or, in `mode` `deploy`, as a deploy would plan it.
 */
export type StageToDescribe = Readonly<{
  stage: string;
  options?: LocalStageOptions;
  mode?: PlanMode;
}>;

/**
 * What the stack declares on each of `stages`, in order, or why Alchemy refused to plan one, with
 * no credential: nothing reaches a Cloudflare account. Alchemy evaluates the stack against the
 * process environment, which differs by stage and options, so the stages are planned in a process
 * of their own (stack/describe.ts), one after another, each under its own environment; they share
 * that process's import of the stack's module graph, most of a plan's cost.
 */
export async function describeStacks(
  stages: readonly StageToDescribe[],
): Promise<readonly PlannedStage[]> {
  // JSON leaves out the variables an environment leaves unset, as `StageRequests` reads it.
  const requests = stages.map(
    ({ stage, options = { realtimeStandIn: false }, mode = { kind: "dev" } }) => ({
      stage,
      deploy: mode.kind === "deploy",
      environment: {
        ...localStageEnvironment(process.env, checkout, options),
        ...(mode.kind === "deploy" ? mode.variables : {}),
      } satisfies LocalStageEnvironment,
    }),
  );

  // The process starts with no stage's variables, credential or secret: each stage's own
  // environment replaces it before that stage is planned.
  const env = localStageEnvironment(process.env, checkout, { realtimeStandIn: false });
  const textModules = new NodeUrl("./textModules.register.ts", import.meta.url).href;
  env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${textModules}`].filter(Boolean).join(" ");

  const child = spawn(process.execPath, [join(checkout, "stack/describe.ts")], {
    cwd: checkout,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 120_000,
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });

  child.stdin.end(JSON.stringify(requests));
  const [stdout, stderr, code] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    exited,
  ]);

  if (code !== 0) throw new Error(`stack/describe.ts exited with ${String(code)}: ${stderr}`);

  return decodePlanned(stdout);
}

/**
 * What the stack declares on `stage`, planned with `options` as its configuration, as `pnpm dev`
 * would start it, or, in `mode` `deploy`, as a deploy would plan it (`describeStacks`). Fails with
 * Alchemy's reason when it refuses to plan the stage.
 */
export async function describeStack(
  stage: string,
  options: LocalStageOptions = { realtimeStandIn: false },
  mode: PlanMode = { kind: "dev" },
): Promise<StackDescription> {
  const [planned] = await describeStacks([{ stage, options, mode }]);

  if (planned === undefined || "refused" in planned)
    throw new Error(`Alchemy refused to plan stage ${stage}: ${planned?.refused ?? "no plan"}`);

  return planned.described;
}

/** The Worker with this logical id, which the description must hold. */
export function describedWorker(description: StackDescription, id: string): DescribedWorker {
  const worker = description.workers[id];

  if (worker === undefined) throw new Error(`The stack declares no Worker ${id}`);

  return worker;
}
