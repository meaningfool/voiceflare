/**
 * The host's platform services: the Durable Object it runs in, its environment, the catalog it
 * starts designs from, the delivery transport for the Start's readiness callback, Realtime's
 * provider credential and the voice Gate's edges. Bindings and storage are read only through these
 * services, so a test replaces a Layer, never a constructor argument. An execution plugged into the
 * host brings its own services with it (`declaration.ts`).
 *
 * Piece: host
 * Implements: D11
 * I/O: the Durable Object's state and environment, and the host's delivery transport.
 * Plan: ../../../docs/plans/runtime-target-design.md#code-structure
 */
import { Context, Effect, Layer } from "effect";
import type { CascadeProviders } from "../../providers/cascade/adapters.ts";
import type { PreparedModelSession } from "../../providers/openaiRealtime/preparedModelSession.ts";
import type { RuntimeDelivery } from "../../runtime/runtimeDelivery.ts";
import { createRuntimeHostDelivery, type ApplicationBindings } from "../../runtimeHostDelivery.ts";
import type { gateTestOptionsRecord } from "../../shared/contracts/gateTestOptions.ts";
import {
  catalogOffers,
  startFromCatalog,
  type CatalogStart,
  type DesignInput,
  type Offer,
} from "../catalog.ts";
import type { Execution } from "../executions/contract/performer.ts";
import type { ClientEvent, RealtimeRaw } from "../executions/realtime/messages.ts";

/** What the host reads of its Worker's environment. */
export type HostEnvironment = ApplicationBindings &
  Readonly<{
    /** OpenAI's key as text, once Runtime's Run controller read it (`worker/runtimeHost.ts`). */
    OPENAI_API_KEY?: string | undefined;
    SONIOX_API_KEY?: string;
    GRADIUM_API_KEY?: string;
    CEREBRAS_API_KEY?: string;
    PROVIDER_HANGUP_TIMEOUT_MS?: string;
    /** The Worker's version, as Runtime's entry reads it from its version metadata binding. */
    VERSION_METADATA?: Readonly<{ id?: string }>;
  }>;

export class HostPlatform extends Context.Service<
  HostPlatform,
  Readonly<{ ctx: DurableObjectState; env: HostEnvironment }>
>()("interview/host/HostPlatform") {}

/** The catalog the host starts a design from, found by the design's input contract (D11). */
export class HostCatalog extends Context.Service<
  HostCatalog,
  Readonly<{
    start<Raw, Command>(
      execution: Execution<Raw, Command>,
      contract: string,
      input: DesignInput,
      now: number,
    ): CatalogStart<Raw, Command>;
  }>
>()("interview/host/HostCatalog") {
  /** The catalog narrowed to the combinations a Runtime offers: any other is refused (D11). */
  static offering(offers: readonly Offer[]): Layer.Layer<HostCatalog> {
    return Layer.succeed(HostCatalog, {
      start: (execution, contract, input, now) =>
        catalogOffers(offers, execution.name, contract)
          ? startFromCatalog(execution, contract, input, now)
          : { kind: "refused", cause: "catalog", contract },
    });
  }
}

/** The host's delivery authorization and transport, as package 7's host provides them. */
export class HostDelivery extends Context.Service<HostDelivery, RuntimeDelivery>()(
  "interview/host/HostDelivery",
) {
  static readonly layer = Layer.effect(
    HostDelivery,
    Effect.gen(function* () {
      const { env } = yield* HostPlatform;

      return createRuntimeHostDelivery(env);
    }),
  );
}

/** The OpenAI key Realtime needs, and the hang-up timeout setting, from the environment. */
export class HostCredentials extends Context.Service<
  HostCredentials,
  Readonly<{ openAiKey: string | null; hangupTimeoutMs: number; workerVersion: string | null }>
>()("interview/host/HostCredentials") {
  static readonly layer = Layer.effect(
    HostCredentials,
    Effect.gen(function* () {
      const { env } = yield* HostPlatform;
      const configured = Number(env.PROVIDER_HANGUP_TIMEOUT_MS ?? "");

      return {
        openAiKey:
          typeof env.OPENAI_API_KEY === "string" && env.OPENAI_API_KEY.length > 0
            ? env.OPENAI_API_KEY
            : null,
        // Package 7's default hang-up timeout (`DEFAULT_PROVIDER_HANGUP_TIMEOUT_MS`).
        hangupTimeoutMs:
          Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 8_000,
        workerVersion: env.VERSION_METADATA?.id ?? null,
      };
    }),
  );
}

/** What the Realtime edge does with each message under a Run's Gate options. */
export type RealtimeGate = Readonly<{
  /** The session the call is created with. */
  callSession(session: PreparedModelSession): PreparedModelSession;
  /** A client event as OpenAI gets it, or null when OpenAI gets none. */
  outgoing(event: ClientEvent): ClientEvent | null;
  /**
   * A server event, then the supplied reply when it answers that event, with the reply's id
   * and tool for the record.
   */
  incoming(raw: RealtimeRaw): Readonly<{
    raws: readonly RealtimeRaw[];
    supplied: Readonly<{ responseId: string; toolName: string }> | null;
  }>;
}>;

/** No Gate options: every Realtime message passes as it is. */
export const openRealtime: RealtimeGate = {
  callSession: (session) => session,
  outgoing: (event) => event,
  incoming: (raw) => ({ raws: [raw], supplied: null }),
};

/** The Gate's options one Run applies at its providers' edges. */
export type GateSession = Readonly<{
  /** The `gate.test_options` record the Run keeps once, as it starts. */
  record: ReturnType<typeof gateTestOptionsRecord>;
  /** Realtime's edge under the options, made for one call. */
  realtime(): RealtimeGate;
  /** Cascade's providers under the options, for one session. */
  cascade(providers: CascadeProviders): CascadeProviders;
}>;

/**
 * The voice Gate's test options (#1059) for a Run of the input contract given, or null when it
 * applies none. Only a local build plugs them in (`gate.ts`); any other Runtime applies none and
 * holds none of their code.
 */
export class HostGate extends Context.Service<HostGate, (contract: string) => GateSession | null>()(
  "interview/host/HostGate",
) {
  static readonly none = Layer.succeed(HostGate, () => null);
}
