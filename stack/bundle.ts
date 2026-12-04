// Builds one of the stack's Workers as Alchemy's deploy builds it, without deploying it:
// `node stack/bundle.ts <stage> <Worker's logical id> <output directory> [<from> <to>]`. With a
// folder `from` and a folder `to`, a module the Worker imports from `from` is built from the same
// place in `to`, as a test builds Lab with its substitute content. The Worker's props are
// the ones the stack's plan holds for the stage (stack/plan.ts), and its source provider bundles
// them with rolldown, as the deploy's does. The output directory receives the bundle's files,
// `modules.json` with every module rolldown loaded into the bundle's graph (relative to the
// checkout, packages included), `compatibility.json` with the compatibility the Worker is uploaded
// with, and `entry.json` with the path of its entry module.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { getCompatibility } from "@alchemy.run/cloudflare/Workers/Compatibility";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import * as Effect from "effect/Effect";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { withPlan } from "./plan.ts";
import { stackName } from "./stages.ts";

type WorkerProps = Cloudflare.Workers.WorkerProps;

const checkout = fileURLToPath(new URL("..", import.meta.url));
const [stage, id, outdir, substituted, substitute] = process.argv.slice(2);

if (stage === undefined || id === undefined || outdir === undefined) {
  console.error("Usage: node stack/bundle.ts <stage> <Worker's logical id> <output directory>");
  process.exit(2);
}

const modules = new Set<string>();

// Every module loaded into the graph, whether or not tree-shaking leaves code of it, as esbuild's
// metafile listed its inputs; rolldown's virtual modules start with a NUL byte.
const moduleList = {
  name: "voiceflare-module-list",
  moduleParsed(info: Readonly<{ id: string }>) {
    if (!info.id.startsWith("\0")) modules.add(relative(checkout, info.id));
  },
};

/** A module of folder `from`, built from the same place in folder `to`. */
const substitution = (from: string, to: string) => ({
  name: "voiceflare-substitute-folder",
  async resolveId(
    this: {
      resolve: (
        source: string,
        importer: string | undefined,
        options: { skipSelf: boolean },
      ) => Promise<{ id: string } | null>;
    },
    source: string,
    importer: string | undefined,
  ) {
    const resolved = await this.resolve(source, importer, { skipSelf: true });

    return resolved === null || !resolved.id.startsWith(from)
      ? null
      : join(to, relative(from, resolved.id));
  },
});

/** The Worker's own props, with the module list among its build plugins; it changes nothing built. */
const withModuleList = (declared: WorkerProps): WorkerProps => ({
  ...declared,
  build: {
    ...declared.build,
    input: {
      ...declared.build?.input,
      plugins: [
        declared.build?.input?.plugins,
        moduleList,
        ...(substituted === undefined || substitute === undefined
          ? []
          : [substitution(substituted, substitute)]),
      ],
    },
  },
});

const built = await Effect.runPromise(
  withPlan(stage, (resources) =>
    Effect.gen(function* () {
      const resource = resources[id];

      if (resource?.type !== "Cloudflare.Worker")
        return yield* Effect.die(new Error(`The stack declares no Worker ${id} on ${stage}`));

      const props = withModuleList(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: the plan holds, for a resource of type Cloudflare.Worker, the props the stack passed to `Cloudflare.Worker`.
        resource.props as WorkerProps,
      );

      const compatibility = getCompatibility(props);
      const source = yield* Cloudflare.Workers.resolveSource(props);

      const output = yield* source.build(
        Cloudflare.Workers.makeSourceContext({
          id,
          fqn: id,
          workerName: props.name ?? id,
          props,
          compatibility,
          stack: { name: stackName, stage },
        }),
      );

      return { bundle: output.bundle, compatibility };
    }).pipe(
      Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), id)),
      Effect.scoped,
      Effect.orDie,
    ),
  ),
);

if (built.bundle === undefined) throw new Error(`${id} has no bundle to build`);

for (const file of built.bundle.files) {
  const path = join(outdir, file.path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, file.content);
}

writeFileSync(join(outdir, "modules.json"), `${JSON.stringify([...modules].sort())}\n`);

writeFileSync(join(outdir, "compatibility.json"), `${JSON.stringify(built.compatibility)}\n`);

// The bundle's entry module, its first file: an Effect Worker's bundle splits into several.
writeFileSync(join(outdir, "entry.json"), `${JSON.stringify(built.bundle.files[0].path)}\n`);
