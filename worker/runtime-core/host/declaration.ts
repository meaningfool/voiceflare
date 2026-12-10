/**
 * What a Runtime serves, as its Worker's entry declares it: each conversation it offers, with
 * the executions it runs that conversation on. The entry plugs each execution into the host with
 * its part of the host and its entry in the Runtime's catalog (`HostedExecution`), and imports
 * nothing of an execution it does not declare: the full Runtime (`worker/runtime.ts`) declares
 * provider-led on Realtime, the one pairing the catalog lists. The host starts only a declared
 * combination, and the Runtime's catalog lists only those (`selections.ts`).
 *
 * Piece: host
 * Implements: D11
 * I/O: none; the hosting each execution brings does its I/O.
 */
import { Context, type Effect, type Scope } from "effect";
import type {
  ConversationInputCheck,
  ProviderKeyName,
} from "../../shared/contracts/conversationSelection.ts";
import type { ConnectionSetup } from "../../shared/contracts/runtimeConnection.ts";
import type { UsageDeclaration } from "../../shared/contracts/runtimeTerminalResult.ts";
import { catalogLists, type Offer } from "../catalog.ts";
import type { HostBackground } from "./background.ts";
import type { ExecutionDiagnostics } from "./diagnosticCatalog.ts";
import type { ExecutionHosting } from "./execution.ts";
import type { HostedRun } from "./hostedRun.ts";
import type { HostCredentials, HostGate, HostPlatform } from "./services.ts";
import type { RunStore } from "./store.ts";

/**
 * One part of an execution, such as Realtime's model, with the providers it may run on and
 * the credential each needs, its provider key: any one whose credential the Runtime holds can
 * serve the part.
 */
type ExecutionPart = Readonly<{
  part: string;
  providers: readonly Readonly<{ provider: string; credential: ProviderKeyName }>[];
}>;

/** An execution's entry in the Runtime's catalog, at its first version. */
export type ExecutionSelection = Readonly<{
  id: string;
  name: string;
  connections: readonly ConnectionSetup[];
  /**
   * Its parts, each with the providers it may run on and their credentials: availability names
   * these, and the Runtime reads every credential they name.
   */
  parts: readonly ExecutionPart[];
  usage: readonly UsageDeclaration[];
  warnings: readonly string[];
  /** The credentials a Run with the Start's settings needs; refuses settings it cannot prepare. */
  runCredentials(
    conversation: string,
    requested: ConversationInputCheck["executionSettings"],
  ): readonly string[];
  /**
   * Whether the execution can carry a conversation of this input, beyond what the design's
   * contract checks, such as Gemini Live's single-session limit; every input when absent.
   */
  acceptsInput?: (agentInput: ConversationInputCheck["agentInput"]) => boolean;
}>;

/**
 * The host's services an execution's part is made from, every execution's alike, and the
 * Durable Object's scope, in which the part builds the services it brings itself, such as its
 * drivers, for the object's life.
 */
type HostServices =
  | HostPlatform
  | HostBackground
  | RunStore
  | HostCredentials
  | HostGate
  | Scope.Scope;

/**
 * Makes a Run on an execution's part of the host, whatever its driver messages and commands,
 * with the diagnostic kinds the execution declares itself (`diagnosticCatalog.ts`).
 */
type RunOn = <Raw, Command, Own extends ExecutionDiagnostics>(
  hosting: ExecutionHosting<Raw, Command, Own>,
  diagnostics: Own,
) => Effect.Effect<HostedRun>;

/** An execution as a Runtime's entry plugs it into the host. */
export type HostedExecution = Readonly<{
  selection: ExecutionSelection;
  /** Whether it runs on stand-ins, which need no credential: only a local or test Runtime's. */
  standIns: boolean;
  /**
   * Whether its part stores a provider call before the Run's Start is decoded (`StoredCall`): a
   * restart then releases that call through this part even when the stored Start no longer
   * decodes (invariant 4).
   */
  storesCalls: boolean;
  /**
   * Its part of the host, made once for the Durable Object from the host's services, with the
   * services it brings itself, such as its drivers: given how the host makes a Run on a part, the
   * Run on this one.
   */
  hosting: Effect.Effect<(on: RunOn) => Effect.Effect<HostedRun>, never, HostServices>;
}>;

/** The executions the Runtime's entry plugs into its host, each once. */
export class HostExecutions extends Context.Service<
  HostExecutions,
  readonly [HostedExecution, ...HostedExecution[]]
>()("runtime-core/host/HostExecutions") {}

/** The conversations, with their identities, names and input contracts, in catalog order. */
const conversations = [
  { id: "provider-led", name: "Provider-led", contract: "provider-led-input/v1" },
] as const;

type Conversation = (typeof conversations)[number];

export type ConversationId = Conversation["id"];

/** One combination a Runtime offers: a conversation on an execution. */
export type Combination = Readonly<{ conversation: Conversation; execution: HostedExecution }>;

export type RuntimeDeclaration = Readonly<{
  /** Its combinations, an execution's together in the order the executions are first named. */
  combinations: readonly Combination[];
  /** The executions its host serves, each once. */
  executions: readonly [HostedExecution, ...HostedExecution[]];
  /** Its combinations as the catalog finds a design: by input contract. */
  offers: readonly Offer[];
}>;

/**
 * Declares a Runtime: each conversation it offers, by its catalog id, with the executions it runs
 * that conversation on. A pairing the catalog does not list is not offered.
 */
export function declareRuntime(
  offered: Partial<Readonly<Record<ConversationId, readonly HostedExecution[]>>>,
): RuntimeDeclaration {
  const offers = (conversation: Conversation, execution: HostedExecution) =>
    catalogLists(execution.selection.id, conversation.contract) &&
    (offered[conversation.id] ?? []).some(
      ({ selection }) => selection.id === execution.selection.id,
    );

  const named = conversations.flatMap((conversation) =>
    (offered[conversation.id] ?? []).filter((execution) => offers(conversation, execution)),
  );

  const executions = named.filter(
    (execution, index) =>
      named.findIndex(({ selection }) => selection.id === execution.selection.id) === index,
  );

  const [first, ...rest] = executions;

  if (first === undefined) throw new Error("a Runtime offers at least one combination");

  const combinations = executions.flatMap((execution) =>
    conversations.flatMap((conversation) =>
      offers(conversation, execution) ? [{ conversation, execution }] : [],
    ),
  );

  return {
    combinations,
    executions: [first, ...rest],
    offers: combinations.map(({ conversation, execution }) => ({
      contract: conversation.contract,
      execution: execution.selection.id,
    })),
  };
}
