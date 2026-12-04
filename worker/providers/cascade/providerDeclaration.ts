import type { Layer } from "effect";
import type { HttpClient } from "effect/http/HttpClient";
import type { ReasoningEffort } from "../../runtime/nativeContracts.ts";
import type { RuntimeLanguage } from "../../shared/contracts/runtimeStart.ts";

/**
 * What a real Cascade adapter is built with: its credential's value and the transport its
 * WebSocket opens over. An adapter that sends HTTP requests sends them with the `HttpClient` its
 * Layer requires (../providerHttpClient.ts).
 */
export type CascadeAdapterOptions = Readonly<{
  apiKey: string;
  /** Opens a provider's WebSocket; the platform's `fetch` unless a caller injects one. */
  transport: typeof fetch;
}>;

/**
 * What one Cascade provider declares next to its adapter, which Cascade's settings and its
 * provider assembly compose: the name a settings group's `provider` gives it, the defaults of
 * its settings, the credential it needs, named as Runtime reads it, the provider its usage
 * entries name, and its adapter, built from that credential and the Run's settings for it. A
 * language model that accepts only some reasoning efforts names them; a Start choosing it with
 * another is refused. A speech provider names the participant languages it accepts; a Start
 * choosing it for another is refused, and the Run's language is part of its settings, never a
 * default. A speech output whose voices each speak one language names each voice's: a Run that
 * names no voice takes the first voice of its language, and a Start naming a voice of another
 * language is refused. Its settings schemas sit beside it, since each group's schema names every
 * provider's own.
 */
export type CascadeProviderDeclaration<
  Settings extends Readonly<{ provider: string }>,
  Service,
> = Readonly<{
  provider: Settings["provider"];
  defaults: Omit<Settings, "language">;
  credentials: readonly [string];
  usage: Readonly<{ provider: string }>;
  reasoningEfforts?: readonly ReasoningEffort[];
  languages?: readonly RuntimeLanguage[];
  voiceLanguages?: Readonly<Record<string, RuntimeLanguage>>;
  adapter(
    options: CascadeAdapterOptions,
    settings: Settings,
  ): Layer.Layer<Service, never, HttpClient>;
}>;
