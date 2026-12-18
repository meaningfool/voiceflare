/**
 * The host's platform services: the Durable Object it runs in, its environment, the catalog it
 * starts designs from, the delivery transport for the Start's readiness callback, the provider
 * credentials its executions declare and the voice Gate's options. Bindings and storage are read
 * only through these services, so a test replaces a Layer, never a constructor argument. An
 * execution plugged into the host brings its own services with it, its drivers among them
 * (`declaration.ts`), and applies the Gate's options at its own providers' edges.
 *
 * Piece: host
 * Implements: none
 * I/O: the Durable Object's state and environment, and the host's delivery transport.
 */
import { Context, Effect, Layer, Redacted } from "effect";
import type { RuntimeDelivery } from "../../runtime/runtimeDelivery.ts";
import { createRuntimeHostDelivery, type ApplicationBinding } from "../../runtimeHostDelivery.ts";
import type { ProviderKeys } from "../../shared/contracts/conversationSelection.ts";
import type {
  GateTestOptions,
  gateTestOptionsRecord,
} from "../../shared/contracts/gateTestOptions.ts";
import {
  catalogOffers,
  startFromCatalog,
  type CatalogStart,
  type DesignInput,
  type Offer,
} from "../catalog.ts";
import type { Execution } from "../executions/contract/performer.ts";
import type { HostCredentialValues } from "./selections.ts";

/**
 * What the host reads of its Worker's environment: its one application's callbacks, and the
 * providers' keys, each `Redacted`, once Runtime's Run controller read them
 * (`worker/runtimeHost.ts`), of which the host reads those its executions declare
 * (`HostCredentials`).
 */
export type HostEnvironment = ApplicationBinding &
  ProviderKeys &
  Readonly<{
    PROVIDER_HANGUP_TIMEOUT_MS?: string;
    /** The Worker's version, as Runtime's entry reads it from its version metadata binding. */
    VERSION_METADATA?: Readonly<{ id?: string }>;
  }>;

/**
 * What the host reads of its Durable Object's state, as workerd's `DurableObjectState` gives it:
 * its SQLite storage, read and written synchronously with its rows as SQL values, its synchronous
 * transactions and its one alarm; `waitUntil`; and `abort`, which resets the object.
 */
export type HostState = Readonly<{
  storage: Readonly<{
    sql: Readonly<{
      exec(
        query: string,
        ...bindings: SqlStorageValue[]
      ): Readonly<{ toArray(): Readonly<Record<string, SqlStorageValue>>[] }>;
    }>;
    transactionSync<Result>(body: () => Result): Result;
    setAlarm(scheduledTime: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  }>;
  waitUntil(task: Promise<unknown>): void;
  abort(reason?: string): void;
}>;

export class HostPlatform extends Context.Service<
  HostPlatform,
  Readonly<{ ctx: HostState; env: HostEnvironment }>
>()("runtime-core/host/HostPlatform") {}

/** The catalog the host starts a design from, found by the design's input contract. */
export class HostCatalog extends Context.Service<
  HostCatalog,
  Readonly<{
    start<Raw, Command>(
      execution: Execution<Raw, Command>,
      contract: string,
      input: DesignInput,
      silenceLimitMs: number | null,
      now: number,
    ): CatalogStart<Raw, Command>;
  }>
>()("runtime-core/host/HostCatalog") {
  /** The catalog narrowed to the combinations a Runtime offers: any other is refused. */
  static offering(offers: readonly Offer[]): Layer.Layer<HostCatalog> {
    return Layer.succeed(HostCatalog, {
      start: (execution, contract, input, silenceLimitMs, now) =>
        catalogOffers(offers, execution.name, contract)
          ? startFromCatalog(execution, contract, input, silenceLimitMs, now)
          : { kind: "refused", cause: "catalog", contract },
    });
  }
}

/** The host's delivery authorization and transport. */
export class HostDelivery extends Context.Service<HostDelivery, RuntimeDelivery>()(
  "runtime-core/host/HostDelivery",
) {
  static readonly layer = Layer.effect(
    HostDelivery,
    Effect.gen(function* () {
      const { env } = yield* HostPlatform;

      return createRuntimeHostDelivery(env);
    }),
  );
}

/**
 * The provider credentials the host's executions declare, each by name, as the environment holds
 * them (an unset or empty one is absent), and the hang-up timeout setting and the Worker's version,
 * from the environment.
 */
export class HostCredentials extends Context.Service<
  HostCredentials,
  Readonly<{
    /**
     * The declared credential of this name, still `Redacted`, or null when the Runtime does not
     * hold it: a driver reads its value only where it builds a request.
     */
    credential(name: string): Redacted.Redacted<string> | null;
    hangupTimeoutMs: number;
    workerVersion: string | null;
  }>
>()("runtime-core/host/HostCredentials") {
  /** The credentials of these names, as the executions a Runtime declares name them. */
  static reading(names: readonly string[]): Layer.Layer<HostCredentials, never, HostPlatform> {
    return Layer.effect(
      HostCredentials,
      Effect.gen(function* () {
        const { env } = yield* HostPlatform;
        const configured = Number(env.PROVIDER_HANGUP_TIMEOUT_MS ?? "");

        const held: HostCredentialValues = Object.fromEntries(
          Object.entries(env).filter(
            (entry): entry is [string, Redacted.Redacted<string>] =>
              names.includes(entry[0]) &&
              Redacted.isRedacted(entry[1]) &&
              Redacted.value(entry[1]).length > 0,
          ),
        );

        return {
          credential: (name) => held[name] ?? null,
          // The default hang-up timeout.
          hangupTimeoutMs:
            Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 8_000,
          workerVersion: env.VERSION_METADATA?.id ?? null,
        };
      }),
    );
  }
}

/**
 * The Gate's options one Run applies: each execution applies them at its own providers' edges,
 * as its provider would behave under them.
 */
export type GateSession = Readonly<{
  /** The `gate.test_options` record the Run keeps once, as it starts. */
  record: ReturnType<typeof gateTestOptionsRecord>;
  options: GateTestOptions;
}>;

/**
 * The voice Gate's test options (#1059) a Run applies, or null when it applies none. Only a local
 * build plugs them in (`gate.ts`); any other Runtime applies none and holds none of their code.
 */
export class HostGate extends Context.Service<HostGate, () => GateSession | null>()(
  "runtime-core/host/HostGate",
) {
  static readonly none = Layer.succeed(HostGate, () => null);
}
