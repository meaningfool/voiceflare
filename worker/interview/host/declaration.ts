/**
 * What a Runtime serves, as its Worker's entry declares it: each interview it offers, with the
 * executions it runs that interview on. The entry plugs each execution into the host with its
 * part of the host and its entry in the Runtime's catalog (`HostedExecution`), and imports
 * nothing of an execution it does not declare: the full Runtime (`worker/runtime.ts`) declares
 * every pairing the catalog lists, on Realtime and Cascade, and production
 * (`worker/runtime.production.ts`) Original on Realtime alone. The host starts only a declared
 * combination, and the Runtime's catalog lists only those (`selections.ts`).
 *
 * Piece: host
 * Implements: D11
 * I/O: none; the hosting each execution brings does its I/O.
 * Plan: ../../../docs/plans/runtime-target-design.md#code-structure
 */
import { Context, type Effect } from "effect";
import type { RealtimeDriver } from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import type { ConversationInputCheck } from "../../shared/contracts/conversationSelection.ts";
import type { ConnectionSetup } from "../../shared/contracts/runtimeConnection.ts";
import type { UsageDeclaration } from "../../shared/contracts/runtimeTerminalResult.ts";
import { catalogLists, type Offer } from "../catalog.ts";
import type { ExecutionHosting } from "./execution.ts";
import type { HostedRun } from "./hostedRun.ts";
import type { HostCredentials, HostGate, HostPlatform } from "./services.ts";
import type { RunStore } from "./store.ts";

/**
 * One part of an execution, such as Cascade's speech input, with the providers it may run on and
 * the credential each needs: any one whose credential the Runtime holds can serve the part.
 */
export type ExecutionPart = Readonly<{
  part: string;
  providers: readonly Readonly<{ provider: string; credential: string }>[];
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
}>;

/** The host's services an execution's part is made from. */
export type HostServices = HostPlatform | RunStore | HostCredentials | RealtimeDriver | HostGate;

/** Makes a Run on an execution's part of the host, whatever its driver messages and commands. */
export type RunOn = <Raw, Command>(
  hosting: ExecutionHosting<Raw, Command>,
) => Effect.Effect<HostedRun>;

/** An execution as a Runtime's entry plugs it into the host. */
export type HostedExecution = Readonly<{
  selection: ExecutionSelection;
  /** Whether it runs on stand-ins, which need no credential: only a local or test Runtime's. */
  standIns: boolean;
  /**
   * Its part of the host, made once for the Durable Object from the host's services: given how
   * the host makes a Run on a part, the Run on this one.
   */
  hosting: Effect.Effect<(on: RunOn) => Effect.Effect<HostedRun>, never, HostServices>;
}>;

/** The executions the Runtime's entry plugs into its host, each once. */
export class HostExecutions extends Context.Service<
  HostExecutions,
  readonly [HostedExecution, ...HostedExecution[]]
>()("interview/host/HostExecutions") {}

/** The interviews, with package 7's identities and names, in catalog order. */
export const conversations = [
  { id: "original-interview", name: "Original interview", contract: "original-interview-input/v1" },
  { id: "goodbye-interview", name: "Dedicated Goodbye", contract: "goodbye-interview-input/v1" },
  { id: "questions-interview", name: "Questions", contract: "questions-interview-input/v1" },
] as const;

export type Conversation = (typeof conversations)[number];

export type ConversationId = Conversation["id"];

/** One combination a Runtime offers: an interview on an execution. */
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
 * Declares a Runtime: each interview it offers, by its catalog id, with the executions it runs
 * that interview on. A pairing the catalog does not list is not offered.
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
