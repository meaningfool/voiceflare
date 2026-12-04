import type {
  CombinationAvailability,
  ConversationSelection,
} from "../../../../worker/shared/contracts/conversationSelection.ts";
import { requestLab, type LabFetch } from "./labApiClient";

export type LabConversationOption = {
  id: string;
  name: string;
  selection: ConversationSelection;
  /** The input format the entry accepts; Lab offers the entry when an editor makes it. */
  inputContract: string;
  /** The connection profiles the entry accepts; each opens the client for its profile. */
  connectionProfiles?: readonly string[];
  /**
   * Whether Runtime can start the entry: its execution's parts, each with its providers and
   * whether Runtime holds each one's credential.
   */
  availability: CombinationAvailability;
};

type AvailabilityPart = CombinationAvailability["parts"][number];

/** Whether Runtime holds the credential of one of the part's providers. */
const served = (part: AvailabilityPart) => part.providers.some(({ held }) => held);

/**
 * Whether Runtime reports it can start the entry: each part of its execution has a provider whose
 * credential Runtime holds. Lab disables an entry it cannot start.
 */
export function canStartLabConversation(option: Pick<LabConversationOption, "availability">) {
  return option.availability.parts.every(served);
}

/**
 * The keys that would let Runtime start the entry: for each part it cannot serve, the
 * credentials of that part's providers, any one of which serves it. Parts with the same
 * alternatives are named once; none when it can start.
 */
export function labMissingKeyAlternatives(
  option: Pick<LabConversationOption, "availability">,
): readonly (readonly string[])[] {
  const alternatives = new Map<string, readonly string[]>();

  for (const part of option.availability.parts) {
    if (served(part)) continue;
    const names = [...new Set(part.providers.map(({ credential }) => credential))];
    alternatives.set(names.join(","), names);
  }

  return [...alternatives.values()];
}

/**
 * The providers Runtime can run one part of the entry's execution on: those whose credential it
 * holds, in its order. Undefined when Runtime names no such part, as on stand-ins, which need no
 * key: then every provider can run it.
 */
export function labRunnableProviders(
  option: Pick<LabConversationOption, "availability">,
  part: string,
): readonly string[] | undefined {
  return option.availability.parts
    .find((candidate) => candidate.part === part)
    ?.providers.filter(({ held }) => held)
    .map(({ provider }) => provider);
}

export function createLabConversationStore(baseUrl: string, fetchImpl?: LabFetch) {
  return {
    list: () =>
      requestLab(
        baseUrl,
        "GET /_api/conversation-selections",
        (lab) => lab.runtime.conversationSelections(),
        { fetchImpl },
      ),
  };
}

export type LabConversationStore = ReturnType<typeof createLabConversationStore>;
