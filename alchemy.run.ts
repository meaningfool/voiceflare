// VoiceFlare's Alchemy stack: Runtime and Lab, two Effect Workers, each its own module's Layer.
// Runtime hosts the Run controller and delivers to Lab, which it binds with `bindWorker` and which
// binds it back. Every stage is local, for `alchemy dev`, with its state in the checkout's
// `.alchemy`: `pnpm dev` runs the `local` stage (scripts/dev/dev.ts), the harness tests and the
// Lab smoke test stages of their own, each with its configuration (stack/environment.ts). The
// stack refuses to plan a deploy: VoiceFlare has none.
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { runtimeDefines, runtimeSecretNames, stageVariables } from "./stack/environment.ts";
import { RuntimeStageBindings } from "./stack/runtime.ts";
import { physicalName, stackName } from "./stack/stages.ts";
import LabLive from "./worker/lab.ts";
import { Lab } from "./worker/labWorker.ts";
import RuntimeLive from "./worker/runtime.ts";
import { Runtime } from "./worker/runtimeController.ts";

export { physicalName };

const flag = (name: string) => Config.Boolean(name).pipe(Config.withDefault(false));

/** A JSON setting decoded with `schema`, when the environment sets it. */
const jsonSetting = <A>(name: string, schema: Schema.Codec<A, string>) =>
  Config.option(Config.String(name)).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<A | undefined>(undefined),
        onSome: (value) => Effect.orDie(Schema.decodeEffect(schema)(value)),
      }),
    ),
  );

const Phrase = Schema.Struct({
  text: Schema.String,
  startSeconds: Schema.Finite,
  endSeconds: Schema.Finite,
});

const Utterances = Schema.Struct({
  text: Schema.String,
  durationSeconds: Schema.Finite,
  segments: Phrase.pipe(Schema.Array, Schema.optionalKey),
}).pipe(Schema.Array, Schema.fromJsonString);

/** Runtime's build constants, from the variables the stage's caller sets (stack/environment.ts). */
const localDefines = Effect.gen(function* () {
  const cascadeStandIns = yield* flag(stageVariables.cascadeStandIns);

  return runtimeDefines({
    cascadeStandIns,
    cascadeStandInUtterances: cascadeStandIns
      ? yield* jsonSetting(stageVariables.cascadeStandInUtterances, Utterances)
      : undefined,
    gate: {
      noTools: yield* flag(stageVariables.gateNoTools),
      suppliedNextQuestion: yield* flag(stageVariables.gateSuppliedNextQuestion),
    },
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
    // Outside Alchemy's local mode, a plan would deploy to a Cloudflare account.
    if (!(yield* Alchemy.AlchemyContext).dev)
      return yield* Effect.die(
        new Error("VoiceFlare runs only locally: start it with pnpm dev, which runs alchemy dev."),
      );

    // A stage binds each provider key its environment sets, all optional. OpenAI's is a Secrets
    // Store secret (stack/runtime.ts); the others are secret text.
    const providerKeys = yield* setSecrets(
      runtimeSecretNames.filter((secret) => secret !== "OPENAI_API_KEY"),
    );

    // Runtime, an Effect Worker hosting the Run controller, is its entry's Layer: every
    // combination, delivering to Lab.
    const runtime = RuntimeLive.pipe(
      Layer.provide(
        Layer.succeed(RuntimeStageBindings, { defines: yield* localDefines, providerKeys }),
      ),
    );

    return yield* Effect.gen(function* () {
      return { runtime: (yield* Runtime).url, lab: (yield* Lab).url };
    }).pipe(Effect.provide([runtime, LabLive]));
  }),
);
