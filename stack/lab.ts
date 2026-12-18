// Lab's props on a local stage (#1328). Lab's entry module (worker/lab.ts) declares the Worker with
// these: Alchemy builds the Worker, and Lab serves its page's built files (`pnpm build`), unless
// the stage starts it without its page, as the stack's harness tests do. Alchemy
// evaluates a Worker's props when it plans and again when the Worker starts; a started Worker
// reads none of them, and has no file to resolve a path against, so each path here is resolved
// only where its module is a file.
import * as Alchemy from "alchemy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { fileURLToPath } from "node:url";
import { Runtime } from "../worker/runtimeController.ts";
import { labAccessBindings, labDevPort } from "./devPorts.ts";
import { inPlan } from "./inPlan.ts";
import { physicalName } from "./stages.ts";

/**
 * What the stack gives Lab on a local stage (alchemy.run.ts): its build constants, which only a
 * harness stage defines (worker/shared/contracts/runtimeLifecyclePolicy.ts), and whether it serves
 * its page's built files, which only a harness stage leaves out (stack/environment.ts,
 * `labWithoutPage`): Lab's API answers without them (worker/lab/labApi.ts).
 */
export class LabStageBindings extends Context.Service<
  LabStageBindings,
  Readonly<{ defines: Readonly<Record<string, string>>; servesPage: boolean }>
>()("voiceflare/stack/LabStageBindings") {}

/** Today's flags, on the new module registry (#1341). */
const compatibility = { date: "2026-06-05", flags: ["nodejs_compat", "new_module_registry"] };

/** Workers Logs, with every invocation. */
const observability = {
  enabled: true,
  headSamplingRate: 1,
  logs: { enabled: true, headSamplingRate: 1, persist: true, invocationLogs: true },
  traces: { enabled: false },
};

/**
 * A path of the checkout, in the plan; none in a started Worker, which reads no path of its props.
 */
const checkoutPath = (path: string): string | undefined =>
  inPlan ? fileURLToPath(new URL(`../${path}`, import.meta.url).href) : undefined;

/**
 * The page's built files (`pnpm build`), which Lab serves at `/` and under `/assets/`. Every
 * request reaches Lab's Worker first, so that its check of who it answers covers the page's files
 * too (worker/lab/labAccess.ts).
 */
const pageAssets = {
  directory: checkoutPath("dist/lab/client") ?? "dist/lab/client",
  notFoundHandling: "single-page-application" as const,
  runWorkerFirst: true,
};

/** Lab's props on the stage, from its entry module `main`. */
export const labProps = (main: string) =>
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const given = yield* Effect.serviceOption(LabStageBindings);

    return {
      name: physicalName(stage, "lab"),
      main,
      workersDev: false,
      compatibility,
      observability,
      ...(yield* labDevPort),
      // A harness stage's startup budget is a build constant, which `pnpm dev` does not define.
      build: {
        input: {
          transform: {
            define: Option.match(given, { onNone: () => ({}), onSome: ({ defines }) => defines }),
          },
        },
      },
      // Lab calls Runtime's RPC methods for its application and forwards a Run's media upgrade
      // over this binding; Runtime's local entry binds Lab back as its one application
      // (worker/runtime.dev.ts).
      // Lab answers only its own page, on its port when the stage fixes one, and the one extra
      // local origin the developer allows (worker/lab/labAccess.ts).
      env: { RUNTIME_WORKER: Runtime, ...(yield* labAccessBindings) },
      // Wrangler's rule adds `fallthrough: true`; Alchemy's rules have no such option.
      rules: [{ type: "Text" as const, globs: ["**/*.md"] }],
      // The page's built files, unless the stage starts Lab without them.
      ...(Option.match(given, { onNone: () => true, onSome: ({ servesPage }) => servesPage })
        ? { assets: pageAssets }
        : {}),
    };
  });
