// Runtime's configuration on a local stage (#1326). OpenAI's key is a Secrets Store secret, read
// with `get()` where Runtime needs it; the stack gives the rest (alchemy.run.ts): the build
// constants and the other provider keys its environment sets. Runtime binds its application, Lab on
// a local stage, itself with `bindWorker`, and its version metadata binding (worker/runtimeHost.ts).
//
// Runtime's local entry (worker/runtime.ts) makes the Worker with these. Alchemy evaluates a Worker's props
// when it plans and again when the Worker starts; a started Worker reads none of them, and the
// stack's bindings are missing there, so each read here is harmless.
import * as Alchemy from "alchemy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import { storeSecret } from "./secrets.ts";
import { openAiApiKeyName, physicalName } from "./stages.ts";

/**
 * What the stack gives Runtime on a local stage: the build constants and provider keys other than
 * OpenAI's that its environment sets.
 */
export class RuntimeStageBindings extends Context.Service<
  RuntimeStageBindings,
  Readonly<{
    defines: Readonly<Record<string, string>>;
    providerKeys: Readonly<Record<string, Redacted.Redacted>>;
  }>
>()("voiceflare/stack/RuntimeStageBindings") {}

/** Today's flags, on the new module registry (#1341). */
const compatibility = {
  date: "2026-06-05",
  flags: ["nodejs_compat", "enable_request_signal", "new_module_registry"],
};

/** Workers Logs, with every invocation. */
const observability = {
  enabled: true,
  headSamplingRate: 1,
  logs: { enabled: true, headSamplingRate: 1, persist: true, invocationLogs: true },
  traces: { enabled: false },
};

/**
 * The Secrets Store secret that holds OpenAI's key on `stage`, bound as `OPENAI_API_KEY`, when the
 * environment sets one (stack/secrets.ts).
 */
const openAiApiKey = (stage: string) =>
  storeSecret({ id: "OpenAiApiKey", binding: "OPENAI_API_KEY", name: openAiApiKeyName(stage) });

/** Runtime's props on the stage, from its entry module `main`. */
export const runtimeProps = (main: string) =>
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const given = yield* Effect.serviceOption(RuntimeStageBindings);
    const openAi = yield* openAiApiKey(stage);

    const bindings = Option.match(given, {
      onNone: () => ({}),
      onSome: ({ providerKeys }) => providerKeys,
    });

    return {
      name: physicalName(stage, "runtime"),
      main,
      compatibility,
      observability,
      workersDev: false,
      // The Realtime stand-in, the voice Gate's test options and a harness stage's startup budget
      // are build constants of a test's stage, which `pnpm dev` does not define
      // (worker/runtimeLocalConfiguration.ts, worker/shared/contracts/runtimeLifecyclePolicy.ts).
      build: {
        input: {
          transform: {
            define: Option.match(given, { onNone: () => ({}), onSome: ({ defines }) => defines }),
          },
        },
      },
      env: {
        ...bindings,
        ...Option.match(openAi, {
          onNone: () => ({}),
          onSome: (secret) => ({ OPENAI_API_KEY: secret }),
        }),
      },
    };
  });
