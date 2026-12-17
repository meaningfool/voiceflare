// VoiceFlare's Alchemy stack, its one stack file, with its state in the checkout's `.alchemy`.
//
// Under `alchemy dev`, a local stage: Runtime and Lab, two Effect Workers, each its own module's
// Layer. Runtime hosts the Run controller and delivers to Lab, which it binds with `bindWorker` and
// which binds it back (worker/runtime.dev.ts). `pnpm dev` runs the `local` stage
// (scripts/dev/dev.ts), the harness tests and the Lab smoke test stages of their own, each with its
// configuration (stack/environment.ts).
//
// Outside it, a deploy's stage: the standalone Runtime alone (worker/runtime.ts), with no Lab, no
// Lab database, no Lab assets and no build constant of a test, its Run controllers restricted to
// the jurisdiction its environment names. No VoiceFlare command deploys it; the stack's tests plan
// it offline (stack/standalone.test.ts).
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import {
  runtimeDefines,
  runtimeSecretNames,
  stageVariables,
  startupBudgetDefines,
} from "./stack/environment.ts";
import { LabStageBindings } from "./stack/lab.ts";
import { RuntimeStageBindings } from "./stack/runtime.ts";
import { physicalName, stackName } from "./stack/stages.ts";
import LabLive from "./worker/lab.ts";
import { Lab } from "./worker/labWorker.ts";
import StandaloneRuntimeLive from "./worker/runtime.ts";
import LocalRuntimeLive from "./worker/runtime.dev.ts";
import { Runtime } from "./worker/runtimeController.ts";

export { physicalName };

const flag = (name: string) => Config.Boolean(name).pipe(Config.withDefault(false));

/** A harness stage's startup budget, which no other stage's caller sets (stack/environment.ts). */
const startupBudgetMs = Config.option(Config.Int(stageVariables.startupBudgetMs)).pipe(
  Config.map(Option.getOrUndefined),
);

/** Runtime's build constants, from the variables the stage's caller sets (stack/environment.ts). */
const localDefines = Effect.gen(function* () {
  return runtimeDefines({
    realtimeStandIn: yield* flag(stageVariables.realtimeStandIn),
    geminiLiveStandIn: yield* flag(stageVariables.geminiLiveStandIn),
    cascadeStandIn: yield* flag(stageVariables.cascadeStandIn),
    gate: { noTools: yield* flag(stageVariables.gateNoTools) },
    startupBudgetMs: yield* startupBudgetMs,
  });
});

/** Those of `names` the process environment sets, each bound as a secret. */
const setSecrets = Effect.fnUntraced(function* (names: readonly string[]) {
  const secrets: Record<string, Redacted.Redacted> = {};

  for (const name of names) {
    const value = yield* Config.option(Config.Redacted(name));

    if (Option.isSome(value)) secrets[name] = value.value;
  }

  return secrets;
});

export default Alchemy.Stack(
  stackName,
  {
    providers: Cloudflare.providers(),
    // Every stage's state is in the checkout's `.alchemy`.
    state: Alchemy.localState(),
    // The process environment alone: a `.env` file in the checkout configures no stage.
    secrets: [Alchemy.Secrets.ProcessEnv()],
  },
  Effect.gen(function* () {
    // Outside Alchemy's local mode, the standalone Runtime alone, which reads its own keys and
    // jurisdiction from the deploy's environment (worker/runtime.ts).
    if (!(yield* Alchemy.AlchemyContext).dev)
      return yield* Effect.gen(function* () {
        return { runtime: (yield* Runtime).url };
      }).pipe(Effect.provide(StandaloneRuntimeLive));

    // A stage binds each provider key its environment sets, all optional. OpenAI's is a Secrets
    // Store secret (stack/runtime.ts); the others are secret text.
    const providerKeys = yield* setSecrets(
      runtimeSecretNames.filter((secret) => secret !== "OPENAI_API_KEY"),
    );

    // Runtime, an Effect Worker hosting the Run controller, is its local entry's Layer: every
    // combination, delivering to Lab, its one bound application (worker/runtime.dev.ts).
    const runtime = LocalRuntimeLive.pipe(
      Layer.provide(
        Layer.succeed(RuntimeStageBindings, { defines: yield* localDefines, providerKeys }),
      ),
    );

    // Lab, an Effect Worker hosting the startup deadlines, built with the stage's startup budget,
    // and serving its page's built files unless the stage starts it without them.
    const lab = LabLive.pipe(
      Layer.provide(
        Layer.succeed(LabStageBindings, {
          defines: startupBudgetDefines({ startupBudgetMs: yield* startupBudgetMs }),
          servesPage: !(yield* flag(stageVariables.labWithoutPage)),
        }),
      ),
    );

    return yield* Effect.gen(function* () {
      return { runtime: (yield* Runtime).url, lab: (yield* Lab).url };
    }).pipe(Effect.provide([runtime, lab]));
  }),
);
