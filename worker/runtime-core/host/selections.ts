/**
 * The Runtime's selections, as the Runtime worker serves them before any Run
 * (`/_runtime/conversation-selections` and the input check): the
 * combinations the Runtime's entry declares (`declaration.ts`), with their ids, names,
 * selections, input contracts, connection
 * profiles, usage and result warnings, and whether each can start with the Runtime's credentials.
 * The catalog decides which design may run on which execution and checks the input with the
 * design's strict contract, as Start does (D11); each execution prepares the Start's settings as
 * its part of the host does, and needs the credentials of the providers they name, none on
 * stand-ins. Without settings, an execution can start when each of its parts has a provider whose
 * credential the Runtime holds (#1198).
 *
 * Piece: host
 * Implements: D11
 */
import {
  type ProviderKeyName,
  type ConversationCatalog,
  type ConversationInputCheck,
  type ConversationSelection,
  conversationInputRefusals,
} from "../../shared/contracts/conversationSelection.ts";
import { checkCatalogInput } from "../catalog.ts";
import type { Combination, RuntimeDeclaration } from "./declaration.ts";

/** The Runtime's credentials, by name; an unset one is absent. */
export type HostCredentialValues = Readonly<Record<string, string>>;

/** Whether the Runtime holds a credential: it is set and not empty. */
function holds(name: string, credentials: HostCredentialValues): boolean {
  return (credentials[name] ?? "").length > 0;
}

/** The credentials among these the Runtime does not hold, in order. */
function lacked(names: readonly string[], credentials: HostCredentialValues): readonly string[] {
  return names.filter((name) => !holds(name, credentials));
}

/** Every combination is at its first version, as each conversation and execution is. */
const version = 1;

function selectionOf({ conversation, execution }: Combination): ConversationSelection {
  return {
    conversation: { id: conversation.id, version },
    execution: { id: execution.selection.id, version },
  };
}

function combinationOf(
  declaration: RuntimeDeclaration,
  selection: ConversationSelection,
): Combination | undefined {
  return declaration.combinations.find(
    ({ conversation, execution }) =>
      conversation.id === selection.conversation.id &&
      selection.conversation.version === version &&
      execution.selection.id === selection.execution.id &&
      selection.execution.version === version,
  );
}

/** Every credential a declared execution's parts name: those the Runtime reads. */
export function hostCredentialNames(declaration: RuntimeDeclaration): readonly ProviderKeyName[] {
  return [
    ...new Set(
      declaration.executions.flatMap(({ selection }) =>
        selection.parts.flatMap(({ providers }) => providers.map(({ credential }) => credential)),
      ),
    ),
  ];
}

/**
 * The catalog, each declared combination with whether it can start with these credentials: its
 * execution's parts, each provider with whether the Runtime holds its credential, named and never
 * valued. On stand-ins it needs none and names no part.
 */
export function selectionCatalog(
  declaration: RuntimeDeclaration,
  credentials: HostCredentialValues,
): ConversationCatalog {
  return {
    selections: declaration.combinations.map((combination) => {
      const { conversation, execution } = combination;
      const { selection } = execution;

      return {
        id: `${conversation.id}-${selection.id}`,
        version,
        name: `${conversation.name} · ${selection.name}`,
        selection: selectionOf(combination),
        connectionProfiles: selection.connections.map(({ profile }) => profile),
        inputContract: conversation.contract,
        usage: selection.usage.map((declared) => ({ ...declared })),
        warnings: [...selection.warnings],
        availability: {
          parts: execution.standIns
            ? []
            : selection.parts.map(({ part, providers }) => ({
                part,
                providers: providers.map(({ provider, credential }) => ({
                  provider,
                  credential,
                  held: holds(credential, credentials),
                })),
              })),
        },
      };
    }),
  };
}

/** The input check's refusal: one of `conversationInputRefusals` or a missing credential. */
export type InputCheckRefusal =
  | (typeof conversationInputRefusals)[number]
  | `missing_credentials:${string}`;

/**
 * The check of a selection's input and the Start's settings before any Run, as Start decides:
 * the declared combination and the design's contract, the execution's settings, then the
 * credentials of the providers they choose. Null when the Start would be accepted.
 */
export function checkSelectionInput(
  declaration: RuntimeDeclaration,
  check: ConversationInputCheck,
  credentials: HostCredentialValues,
): InputCheckRefusal | null {
  const combination = combinationOf(declaration, check.selection);

  if (combination === undefined) return "conversation_selection_unavailable";
  const { conversation, execution } = combination;

  const checked = checkCatalogInput(
    execution.selection.id,
    conversation.contract,
    check.agentInput,
  );

  if (checked === "catalog") return "conversation_selection_unavailable";

  if (checked === "input") return "invalid_conversation_input";

  if (execution.selection.acceptsInput?.(check.agentInput) === false)
    return "invalid_conversation_input";
  let needed: readonly string[];

  try {
    needed = execution.selection.runCredentials(conversation.id, check.executionSettings);
  } catch {
    return "invalid_execution_settings";
  }

  const lacking = execution.standIns ? [] : lacked(needed, credentials);

  return lacking.length > 0 ? `missing_credentials:${lacking.join(",")}` : null;
}
