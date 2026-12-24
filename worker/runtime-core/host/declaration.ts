/**
 * What a Runtime serves, as its Worker's entry declares it: each conversation it offers, with
 * the executions it runs that conversation on. The entry plugs each execution into the host with
 * its part of the host and its entry in the Runtime's catalog (`HostedExecution`), and imports
 * nothing of an execution it does not declare: the full Runtime (`worker/runtime.local.ts`) and the
 * standalone one a deploy runs (`worker/runtime.ts`) declare provider-led on Realtime, on Gemini
 * Live and on Cascade, and ordered steps on Cascade, the pairings the catalog lists. A combination
 * is offered only when the catalog lists it and the execution supports what its design declares it
 * needs, its reply mode and observing (`capabilitiesOf`), as the Run checks again at Start. The
 * host starts only a declared combination, and the Runtime's catalog lists only those
 * (`selections.ts`).
 *
 * What an execution offers depends on the combination: its parts, its settings, its usage and its
 * check of a Start are those it offers a design with these needs (`ExecutionSelection.offer`), so
 * that Cascade offers ordered steps, which observes, a fourth part, its decision model, and
 * provider-led its three. Every reader of a Runtime's combinations, its catalog, its credentials,
 * its input and connection checks, reads them from the combination's offer, through this one
 * path.
 *
 * Piece: host
 * Implements: none
 * I/O: none; the hosting each execution brings does its I/O.
 */
import { Context, type Effect, type Result, type Scope } from "effect";
import type {
  ConversationInputCheck,
  ProviderKeyName,
} from "../../shared/contracts/conversationSelection.ts";
import type { LanguageRefusal, ProviderLanguages } from "../../shared/contracts/languages.ts";
import type { ConnectionSetup } from "../../shared/contracts/runtimeConnection.ts";
import type { UsageDeclaration } from "../../shared/contracts/runtimeTerminalResult.ts";
import { capabilitiesOf, catalogLists, type DesignCapabilities, type Offer } from "../catalog.ts";
import type { ExecutionCapabilities } from "../executions/contract/performer.ts";
import type { HostBackground } from "./background.ts";
import type { ExecutionDiagnostics } from "./diagnosticCatalog.ts";
import type { ExecutionHosting } from "./execution.ts";
import type { JsonObject } from "./executionSettings.ts";
import type { HostedRun } from "./hostedRun.ts";
import type { HostCredentials, HostGate, HostPlatform } from "./services.ts";
import type { RunStore } from "./store.ts";

/**
 * A provider registered for one of an execution's parts: the credential it needs, its provider
 * key; its settings, as the strict JSON Schema generated from the Effect Schema the execution
 * decodes them with (`executionSettings.ts`), and those it recommends to start from; and, for a
 * provider that hears or speaks, the languages it supports.
 */
type ProviderDeclared = Readonly<{
  provider: string;
  credential: ProviderKeyName;
  settingsSchema: JsonObject;
  recommended: JsonObject;
  languages?: ProviderLanguages;
}>;

/**
 * One part of an execution, such as Realtime's model, with the providers it may run on: any one
 * whose credential the Runtime holds can serve the part.
 */
type ExecutionPart = Readonly<{ part: string; providers: readonly ProviderDeclared[] }>;

/** What an execution checks of a Start before any Run: its input, its settings and its language. */
export type ExecutionStartCheck = Readonly<{
  agentInput: ConversationInputCheck["agentInput"];
  executionSettings: ConversationInputCheck["executionSettings"];
  language: ConversationInputCheck["language"];
}>;

/**
 * Why an execution refuses a Start before any Run: an input it cannot carry, such as Gemini Live's
 * past its session limit, settings it cannot prepare, or a language, or a voice in it, its
 * providers do not support.
 */
export type ExecutionStartRefusal =
  | "invalid_conversation_input"
  | "invalid_execution_settings"
  | LanguageRefusal;

/** What an execution offers one combination: what depends on the design it runs. */
export type ExecutionOffer = Readonly<{
  /**
   * Its parts, each with the providers it may run on, their credentials, settings and languages:
   * the catalog lists them all, with whether the Runtime holds each credential, and the Runtime
   * reads every credential they name.
   */
  parts: readonly ExecutionPart[];
  /**
   * The Start's settings, whole, as the catalog publishes them: their strict JSON Schema, composed
   * from its parts' providers' settings, and the settings they recommend.
   */
  settings: Readonly<{ schema: JsonObject; recommended: JsonObject }>;
  usage: readonly UsageDeclaration[];
  /**
   * The check of a Start before any Run, as its part of the host decides at Start: the
   * credentials a Run with these settings needs, or why it refuses them.
   */
  check(start: ExecutionStartCheck): Result.Result<readonly string[], ExecutionStartRefusal>;
}>;

/** An execution's entry in the Runtime's catalog, at its first version. */
export type ExecutionSelection = Readonly<{
  id: string;
  name: string;
  /**
   * What a design may need of it, as its execution declares it (`Execution.capabilities`): its
   * reply modes, and whether it observes.
   */
  capabilities: ExecutionCapabilities;
  connections: readonly ConnectionSetup[];
  warnings: readonly string[];
  /**
   * What it offers a design that needs `needs`, a design it supports: its parts, settings, usage
   * and check, which may differ by what the design needs, such as observing.
   */
  offer(needs: DesignCapabilities): ExecutionOffer;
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
  /**
   * Whether its part stores a provider call before the Run's Start is decoded (`StoredCall`): a
   * restart then releases that call through this part even when neither the Run's envelope nor its
   * Start decodes any more (invariant 4), and a Run with none stored never got one. Of a Run on an
   * execution that stores none, its absence tells nothing.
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
  { id: "ordered-steps", name: "Ordered steps", contract: "ordered-steps-input/v1" },
] as const;

type Conversation = (typeof conversations)[number];

export type ConversationId = Conversation["id"];

/**
 * One combination a Runtime offers: a conversation on an execution, with what the execution offers
 * that conversation's design.
 */
export type Combination = Readonly<{
  conversation: Conversation;
  execution: HostedExecution;
  offer: ExecutionOffer;
}>;

export type RuntimeDeclaration = Readonly<{
  /** Its combinations, an execution's together in the order the executions are first named. */
  combinations: readonly Combination[];
  /** The executions its host serves, each once. */
  executions: readonly [HostedExecution, ...HostedExecution[]];
  /** Its combinations as the catalog finds a design: by input contract. */
  offers: readonly Offer[];
}>;

/**
 * What the design of this input contract needs, when the execution supports it; null when it
 * does not, or when the catalog has no such design.
 */
function supported(
  capabilities: ExecutionCapabilities,
  contract: string,
): DesignCapabilities | null {
  const needed = capabilitiesOf(contract);

  return needed !== null &&
    capabilities.replies.includes(needed.replies) &&
    (!needed.observe || capabilities.observe)
    ? needed
    : null;
}

/**
 * Declares a Runtime: each conversation it offers, by its catalog id, with the executions it runs
 * that conversation on. A pairing the catalog does not list, or whose execution lacks what its
 * design declares, is not offered.
 */
export function declareRuntime(
  offered: Partial<Readonly<Record<ConversationId, readonly HostedExecution[]>>>,
): RuntimeDeclaration {
  /** What the design of `conversation` needs of `execution`, when it is offered there. */
  const needsOf = (conversation: Conversation, execution: HostedExecution) =>
    catalogLists(execution.selection.id, conversation.contract) &&
    (offered[conversation.id] ?? []).some(
      ({ selection }) => selection.id === execution.selection.id,
    )
      ? supported(execution.selection.capabilities, conversation.contract)
      : null;

  const offers = (conversation: Conversation, execution: HostedExecution) =>
    needsOf(conversation, execution) !== null;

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
    conversations.flatMap((conversation): Combination[] => {
      const needs = needsOf(conversation, execution);

      return needs === null
        ? []
        : [{ conversation, execution, offer: execution.selection.offer(needs) }];
    }),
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
