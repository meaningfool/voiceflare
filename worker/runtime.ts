/**
 * Runtime, as VoiceFlare deploys it standalone (alchemy.run.ts outside `alchemy dev`): a Worker of
 * its own, with no Lab and no stand-in. It declares every combination the catalog lists, each on
 * its providers, provider-led on Realtime, Gemini Live and Cascade and ordered steps on Cascade,
 * and binds each provider key the deploy's environment sets. It answers over HTTP only a Run's
 * media upgrade (`runtimeMediaHttp`, worker/runtimeWorker.ts), never a Run's state or
 * diagnostics; the Run accepts the upgrade only with its attachment token, and, with no
 * application to name its pages' origins, this Runtime refuses every upgrade that carries an
 * `Origin`. Its Run controllers are restricted to the jurisdiction the deploy's environment
 * names in `VOICEFLARE_RUNTIME_JURISDICTION`, such as `eu`, and unrestricted without it. VoiceFlare
 * has no application of its own to deploy, so this Runtime binds none, and its host refuses every
 * Start (`runtime_delivery_unconfigured`): an application deploys its Runtime from its own stack,
 * with `runtimeEntry` and `runtimeWorkerProps` (worker/runtimeHost.ts), its own declaration and
 * its own Worker. The local Runtime, with Lab and the build-gated stand-ins, is
 * `worker/runtime.dev.ts`.
 */
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import { declareRuntime } from "./runtime-core/host/declaration.ts";
import { hostedCascadeOn } from "./runtime-core/host/executions/cascade.ts";
import { hostedGeminiLiveOn } from "./runtime-core/host/executions/geminiLive.ts";
import { hostedRealtimeOn } from "./runtime-core/host/executions/realtime.ts";
import { hostCredentialNames } from "./runtime-core/host/selections.ts";
import { runtimeEntry, runtimeWorkerProps } from "./runtimeHost.ts";
import type { RuntimeJurisdiction } from "./runtimeWorker.ts";

/** Cascade on its parts' providers, which provider-led and ordered steps share. */
const cascade = hostedCascadeOn({});

/**
 * Provider-led on Realtime on OpenAI, Gemini Live on Google and Cascade, and ordered steps on
 * Cascade alone.
 */
const declaration = declareRuntime({
  "provider-led": [hostedRealtimeOn({}), hostedGeminiLiveOn({}), cascade],
  "ordered-steps": [cascade],
});

/** The jurisdictions a Durable Object can be restricted to. */
const jurisdictions = ["eu", "fedramp", "fedramp-high", "us"] as const satisfies readonly [
  RuntimeJurisdiction,
  ...RuntimeJurisdiction[],
];

/**
 * The jurisdiction the deploy's environment names in `VOICEFLARE_RUNTIME_JURISDICTION`, or none;
 * any other value fails the plan. Read as the Worker starts, where Alchemy binds the value its plan
 * read, so the deployed Worker restricts its Run controllers as planned.
 */
const jurisdiction = Config.option(
  Config.Literals(jurisdictions, "VOICEFLARE_RUNTIME_JURISDICTION"),
).pipe(Config.map(Option.getOrUndefined));

/**
 * Each provider key the declared executions read that the deploy's environment sets, as secret
 * text. A started Worker evaluates its props again and reads none of them; there each name may
 * hold another binding, which is read as unset.
 */
const providerKeys = Effect.gen(function* () {
  const keys: Record<string, Redacted.Redacted> = {};

  for (const name of hostCredentialNames(declaration)) {
    const value = yield* Config.option(Config.Redacted(name)).pipe(
      Effect.orElseSucceed(() => Option.none()),
    );

    if (Option.isSome(value)) keys[name] = value.value;
  }

  return keys;
});

export default runtimeEntry({
  declaration,
  props: Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;

    return runtimeWorkerProps({
      name: `voiceflare-${stage}-runtime`,
      main: import.meta.url,
      env: yield* providerKeys,
    });
  }),
  jurisdiction,
});
