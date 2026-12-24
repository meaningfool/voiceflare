/**
 * The Runtime's selections, as the Runtime worker serves them before any Run (its RPC method
 * `listConversationSelections` and the input check): the
 * combinations the Runtime's entry declares (`declaration.ts`), with their ids, names,
 * selections, input contracts, connection profiles, usage and result warnings, every part their
 * execution offers their design with its providers, each provider's settings and languages and
 * whether the Runtime holds its credential, and the Start's settings whole. Each is read from the
 * combination's offer (`ExecutionSelection.offer`): ordered steps on Cascade lists four parts, its
 * decision model among them, and provider-led on Cascade three.
 * The catalog decides which design may run on which execution and checks the input with the
 * design's strict contract, as Start does; each execution checks the Start's settings and
 * language as its part of the host does, and needs the credentials of the providers they name.
 * An execution can start when each of its parts has a provider whose credential the Runtime
 * holds (#1198), whatever driver or connection its entry gives it.
 *
 * Piece: host
 * Implements: none
 */
import { Redacted, Result } from "effect";
import type {
  ProviderKeyName,
  ConversationCatalog,
  ConversationInputCheck,
  ConversationSelection,
  conversationInputRefusals,
} from "../../shared/contracts/conversationSelection.ts";
import type { LanguageRefusal } from "../../shared/contracts/languages.ts";
import { checkCatalogInput } from "../catalog.ts";
import type { Combination, RuntimeDeclaration } from "./declaration.ts";

/** The Runtime's credentials, by name, each `Redacted`; an unset one is absent. */
export type HostCredentialValues = Readonly<Record<string, Redacted.Redacted<string>>>;

/** Whether the Runtime holds a credential: it is set and not empty. */
function holds(name: string, credentials: HostCredentialValues): boolean {
  const credential = credentials[name];

  return credential !== undefined && Redacted.value(credential).length > 0;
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

/** Every credential a declared combination's parts name: those the Runtime reads. */
export function hostCredentialNames(declaration: RuntimeDeclaration): readonly ProviderKeyName[] {
  return [
    ...new Set(
      declaration.combinations.flatMap(({ offer }) =>
        offer.parts.flatMap(({ providers }) => providers.map(({ credential }) => credential)),
      ),
    ),
  ];
}

/**
 * The catalog, each declared combination with its execution's parts, always: each provider with
 * its settings, its languages and whether the Runtime holds its credential, named and never
 * valued.
 */
export function selectionCatalog(
  declaration: RuntimeDeclaration,
  credentials: HostCredentialValues,
): ConversationCatalog {
  return {
    selections: declaration.combinations.map((combination) => {
      const { conversation, execution, offer } = combination;
      const { selection } = execution;

      return {
        id: `${conversation.id}-${selection.id}`,
        version,
        name: `${conversation.name} · ${selection.name}`,
        selection: selectionOf(combination),
        connectionProfiles: selection.connections.map(({ profile }) => profile),
        inputContract: conversation.contract,
        usage: offer.usage.map((declared) => ({ ...declared })),
        warnings: [...selection.warnings],
        parts: offer.parts.map(({ part, providers }) => ({
          part,
          providers: providers.map(
            ({ provider, credential, settingsSchema, recommended, languages }) => ({
              provider,
              credential,
              held: holds(credential, credentials),
              settingsSchema,
              recommended,
              ...(languages === undefined ? {} : { languages }),
            }),
          ),
        })),
        executionSettings: offer.settings,
      };
    }),
  };
}

/**
 * The input check's refusal: one of `conversationInputRefusals`, a language its execution does not
 * support, or a voice in it, or a missing credential.
 */
export type InputCheckRefusal =
  | (typeof conversationInputRefusals)[number]
  | LanguageRefusal
  | `missing_credentials:${string}`;

/**
 * The check of a selection's input and the Start's settings and language before any Run, as Start
 * decides: the declared combination and the design's contract, then the execution's check of the
 * input, the settings and the language, then the credentials of the providers they choose. Null
 * when the Start would be accepted.
 */
export function checkSelectionInput(
  declaration: RuntimeDeclaration,
  check: ConversationInputCheck,
  credentials: HostCredentialValues,
): InputCheckRefusal | null {
  const combination = combinationOf(declaration, check.selection);

  if (combination === undefined) return "conversation_selection_unavailable";
  const { conversation, execution, offer } = combination;

  const checked = checkCatalogInput(
    execution.selection.id,
    conversation.contract,
    check.agentInput,
  );

  if (checked === "catalog") return "conversation_selection_unavailable";

  if (checked === "input") return "invalid_conversation_input";
  const started = offer.check(check);

  if (Result.isFailure(started)) return started.failure;
  const lacking = lacked(started.success, credentials);

  return lacking.length > 0 ? `missing_credentials:${lacking.join(",")}` : null;
}
