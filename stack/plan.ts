// The stack's plan on a stage, made locally from an empty state: every resource is one Alchemy
// would create, with the props the stack declares for it, under `alchemy dev` or, for a deploy's
// stage, outside it. Nothing is deployed, no provider is called and the checkout's own state is not
// read. stack/describe.ts and stack/bundle.ts read it.
import { ArtifactStore, createArtifactStore } from "alchemy/Artifacts";
import { evalStack } from "alchemy/EvalStack";
import * as Interaction from "alchemy/Interaction";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import Stack from "../alchemy.run.ts";

/** A resource the stack declares, as the plan holds it. */
export type PlannedResource = Readonly<{
  type: string;
  props: unknown;
  bindings: unknown;
  /** What a deploy may do to it: `protect` refuses a plan that replaces or deletes it. */
  removalPolicy: "retain" | "destroy" | "protect";
}>;

/** What the plan says of each resource beside its props: its type and its removal policy. */
const decodeNode = Schema.decodeUnknownEffect(
  Schema.Struct({
    resource: Schema.Struct({
      Type: Schema.String,
      RemovalPolicy: Schema.Literals(["retain", "destroy", "protect"]),
    }),
  }),
);

/**
 * Runs `use` on the stack's plan for `stage`, by logical id, in the stack's own context, where
 * its resources' environment values resolve and Alchemy's platform services are provided: the plan
 * `alchemy dev` makes, or with `dev` false the one a deploy makes. Alchemy's logs are left out.
 */
export const withPlan = <A, E, R>(
  stage: string,
  use: (resources: Readonly<Record<string, PlannedResource>>) => Effect.Effect<A, E, R>,
  { dev }: Readonly<{ dev: boolean }> = { dev: true },
) =>
  evalStack(
    Stack,
    (compiled) =>
      Effect.gen(function* () {
        const plan = yield* Alchemy.Plan.make(compiled, {}).pipe(
          Effect.provide(Alchemy.inMemoryState()),
        );

        const resources: Record<string, PlannedResource> = {};

        for (const [id, node] of Object.entries(plan.resources)) {
          const { resource } = yield* decodeNode(node);
          const props: unknown = "props" in node ? node.props : undefined;

          resources[id] = {
            type: resource.Type,
            props,
            bindings: node.bindings,
            removalPolicy: resource.RemovalPolicy,
          };
        }

        return yield* use(resources);
      }),
    { stage, dev },
  ).pipe(
    // What evalStack's type asks of its caller; the stack's own context provides each.
    Effect.provide(Alchemy.inMemoryState()),
    Effect.provideService(Alchemy.AuthProviders, {}),
    Effect.provide(Interaction.layerNonInteractive()),
    Effect.provideService(ArtifactStore, createArtifactStore()),
    Effect.provide(Logger.layer([])),
  );
