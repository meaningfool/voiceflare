// What the stack declares on a stage, as Alchemy plans it: each Worker's name, entry module,
// compatibility, bindings, exposure and asset routing. Checks and tests outside the stack's
// TypeScript project read it here: `stack/describe.ts` plans the stack in a process of its own,
// with no credential and no secret, and prints this description. Nothing is deployed.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, URL as NodeUrl } from "node:url";
import { promisify } from "node:util";
import * as Schema from "effect/Schema";
import { localStageEnvironment, type LocalStageOptions } from "./environment.ts";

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

/** Each Worker the stack declares on a stage, by its logical id (`Runtime`, `Lab`). */
export const StackDescription = Schema.Record(Schema.String, DescribedWorker);

export type StackDescription = typeof StackDescription.Type;

const decodeDescription = Schema.decodeUnknownSync(Schema.fromJsonString(StackDescription));

const checkout = fileURLToPath(new NodeUrl("..", import.meta.url));
const run = promisify(execFile);

/**
 * The stack's Workers on `stage`, planned with `options` as its configuration, as `pnpm dev`
 * would start it. Each description is a process of its own: Alchemy evaluates the stack against
 * the process's environment, which differs by stage and options, so callers that describe two
 * stages at once cannot share one (#1378).
 */
export async function describeStack(
  stage: string,
  options: LocalStageOptions = { cascadeStandIns: false },
): Promise<StackDescription> {
  const env = localStageEnvironment(process.env, checkout, options);
  const textModules = new NodeUrl("./textModules.register.ts", import.meta.url).href;
  env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${textModules}`].filter(Boolean).join(" ");

  const { stdout } = await run(process.execPath, [join(checkout, "stack/describe.ts"), stage], {
    cwd: checkout,
    env,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
  });

  return decodeDescription(stdout);
}

/** The Worker with this logical id, which the description must hold. */
export function describedWorker(description: StackDescription, id: string): DescribedWorker {
  const worker = description[id];

  if (worker === undefined) throw new Error(`The stack declares no Worker ${id}`);

  return worker;
}
