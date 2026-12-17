// Prints what the stack declares on each stage it is asked for as JSON (stack/description.ts),
// from the stack's plan (stack/plan.ts): the plan `alchemy dev` makes, or the one a deploy makes.
// `node stack/describe.ts` reads its stages from its standard input, each with the process
// environment that configures it, and plans them one after another in this one process:
// importing the stack's module graph is most of a plan's cost, so it is paid once. A stage Alchemy
// refuses to plan is reported refused, with why, and the next stage is planned all the same.
// `describeStacks` passes environments without credentials or secrets.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { relative, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import {
  StageRequests,
  type DescribedBinding,
  type DescribedWorker,
  type PlannedStage,
  type StackDescription,
} from "./description.ts";
import { withPlan, type PlannedResource } from "./plan.ts";

const checkout = fileURLToPath(new URL("..", import.meta.url));

/** A path the stack gives, relative to the checkout. */
const fromCheckout = (path: string) => relative(checkout, resolve(checkout, path));

/** A custom domain, by its hostname or with its options. */
const DomainEntry = Schema.Union([Schema.String, Schema.Struct({ name: Schema.String })]);

const isDomainList = Schema.is(Schema.Array(DomainEntry));

/** What the description reads of a Worker's props; the rest are Alchemy's own. */
const WorkerProps = Schema.Struct({
  name: Schema.String,
  main: Schema.String,
  compatibility: Schema.Struct({ date: Schema.String, flags: Schema.Array(Schema.String) }),
  workersDev: Schema.optional(Schema.Boolean),
  domain: Schema.optional(Schema.Union([DomainEntry, Schema.Array(DomainEntry)])),
  routes: Schema.optional(Schema.Array(Schema.Struct({ pattern: Schema.String }))),
  env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  build: Schema.optional(
    Schema.Struct({
      input: Schema.optional(
        Schema.Struct({
          transform: Schema.optional(
            Schema.Struct({
              define: Schema.optional(Schema.Record(Schema.String, Schema.String)),
            }),
          ),
        }),
      ),
    }),
  ),
  assets: Schema.optional(
    Schema.Struct({
      directory: Schema.String,
      notFoundHandling: Schema.optional(Schema.String),
      runWorkerFirst: Schema.optional(Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])),
      headers: Schema.optional(Schema.String),
    }),
  ),
});

/** The bindings Alchemy plans for a Worker, by Cloudflare's binding shape. */
const PlannedBindings = Schema.Array(
  Schema.Struct({
    data: Schema.Struct({
      bindings: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          name: Schema.String,
          entrypoint: Schema.optional(Schema.String),
          className: Schema.optional(Schema.String),
          text: Schema.optional(Schema.String),
        }),
      ),
    }),
  }),
);

/** A resource a binding refers to, once its environment value is resolved. */
const BoundResource = Schema.Struct({
  Type: Schema.String,
  Props: Schema.Struct({ name: Schema.optional(Schema.String) }),
});

const EntrypointBinding = Schema.Struct({
  kind: Schema.Literal("Cloudflare.WorkerEntrypoint"),
  worker: BoundResource,
});

const decodeProps = Schema.decodeUnknownEffect(WorkerProps);
const decodeBindings = Schema.decodeUnknownEffect(PlannedBindings);
const isBoundResource = Schema.is(BoundResource);
const isEntrypointBinding = Schema.is(EntrypointBinding);

/** The resource an environment value names: a Worker, an entrypoint's Worker or a database. */
const boundResource = (value: unknown) =>
  Effect.gen(function* () {
    const resolved: unknown = Effect.isEffect(value)
      ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion, effecttsgo/unsafe-effect-type-assertion, effecttsgo/any-unknown-in-error-context -- SAFETY: an environment value the stack gives a Worker is a resource or a binding that the stack's own context resolves, and once the stack is planned it neither fails nor needs another service.
        yield* value as Effect.Effect<unknown>
      : value;

    if (isEntrypointBinding(resolved)) return Option.some(resolved.worker);

    return isBoundResource(resolved) ? Option.some(resolved) : Option.none();
  });

const domainNames = (domain: (typeof WorkerProps.Type)["domain"]): readonly string[] => {
  if (domain === undefined) return [];
  const domains = isDomainList(domain) ? domain : [domain];

  return domains.map((entry) => (typeof entry === "string" ? entry : entry.name));
};

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** One planned binding as the description gives it, with the resource it names. */
const describeBinding = (
  planned: (typeof PlannedBindings.Type)[number]["data"]["bindings"][number],
  target: string | undefined,
): DescribedBinding => {
  const binding: Writable<DescribedBinding> = { type: planned.type };

  if (planned.type === "service" && target !== undefined) binding.worker = target;

  if (planned.type === "d1" && target !== undefined) binding.database = target;

  if (planned.entrypoint !== undefined) binding.entrypoint = planned.entrypoint;

  if (planned.className !== undefined) binding.className = planned.className;

  // A secret's value is never described.
  if (planned.type === "plain_text" && planned.text !== undefined) binding.text = planned.text;

  return binding;
};

const describeAssets = (
  assets: NonNullable<(typeof WorkerProps.Type)["assets"]>,
): NonNullable<DescribedWorker["assets"]> => {
  const described: Writable<NonNullable<DescribedWorker["assets"]>> = {
    directory: fromCheckout(assets.directory),
  };

  if (assets.notFoundHandling !== undefined) described.notFoundHandling = assets.notFoundHandling;

  if (Array.isArray(assets.runWorkerFirst)) described.runWorkerFirst = assets.runWorkerFirst;

  if (assets.headers !== undefined) described.headers = assets.headers;

  return described;
};

const describeWorker = (node: PlannedResource) =>
  Effect.gen(function* () {
    const props = yield* decodeProps(node.props);
    const env = props.env ?? {};
    const bindings: Record<string, DescribedBinding> = {};

    for (const planned of yield* decodeBindings(node.bindings))
      for (const binding of planned.data.bindings) {
        const target = yield* boundResource(env[binding.name]);

        bindings[binding.name] = describeBinding(
          binding,
          Option.getOrUndefined(target)?.Props.name,
        );
      }

    // A value the Worker's init read from its configuration, which Alchemy adds to its `env`
    // once the plan's bindings are made and deploys as secret text, as any secret in `env`.
    for (const [name, value] of Object.entries(env))
      if (bindings[name] === undefined && Redacted.isRedacted(value))
        bindings[name] = { type: "secret_text" };

    // Alchemy binds a Worker's assets as ASSETS when it uploads them.
    if (props.assets !== undefined) bindings.ASSETS = { type: "assets" };

    const described: Writable<DescribedWorker> = {
      name: props.name,
      main: fromCheckout(props.main),
      compatibility: props.compatibility,
      defines: props.build?.input?.transform?.define ?? {},
      domains: domainNames(props.domain),
      routes: (props.routes ?? []).map(({ pattern }) => pattern),
      bindings,
    };

    if (props.workersDev !== undefined) described.workersDev = props.workersDev;

    if (props.assets !== undefined) described.assets = describeAssets(props.assets);

    return described;
  });

/** What the stack declares on `stage`, from the plan `alchemy dev` makes or, with `dev` false, a deploy's. */
const describe = (stage: string, dev: boolean) =>
  withPlan(
    stage,
    (resources) =>
      Effect.gen(function* () {
        const types: Record<string, string> = {};
        const workers: Record<string, DescribedWorker> = {};

        for (const [id, resource] of Object.entries(resources)) {
          types[id] = resource.type;

          if (resource.type === "Cloudflare.Worker") workers[id] = yield* describeWorker(resource);
        }

        return { resources: types, workers } satisfies StackDescription;
      }),
    { dev },
  );

const requests = Schema.decodeUnknownSync(Schema.fromJsonString(StageRequests))(
  await text(process.stdin),
);
const planned: PlannedStage[] = [];

for (const { stage, deploy, environment } of requests) {
  // Alchemy evaluates the stack against the process environment, which it reads afresh on each
  // plan: each stage plans under its own, and nothing of the stage before it is left.
  for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
  Object.assign(process.env, environment);

  const exit = await Effect.runPromiseExit(describe(stage, !deploy));

  planned.push(
    Exit.isSuccess(exit) ? { described: exit.value } : { refused: Cause.pretty(exit.cause) },
  );
}

process.stdout.write(`${JSON.stringify(planned)}\n`);
