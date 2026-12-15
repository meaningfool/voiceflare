import type {
  ConversationCatalog,
  ExecutionPartDeclaration,
  ProviderDeclaration,
} from "../../../../worker/shared/contracts/conversationSelection.ts";
import { requestLab, type LabFetch } from "./labApiClient";

/**
 * One entry of Runtime's catalog, as Lab offers it: its selection, the input format it accepts,
 * which Lab offers when an editor makes it, its connection profiles, each of which opens the
 * client for its profile, and its execution's parts, each with its providers, their settings,
 * their languages and whether Runtime holds each one's credential.
 */
export type LabConversationOption = ConversationCatalog["selections"][number];

/** Whether Runtime holds the credential of one of the part's providers. */
const served = (part: ExecutionPartDeclaration) => part.providers.some(({ held }) => held);

/**
 * Whether Runtime reports it can start the entry: it runs on stand-ins, or each part of its
 * execution has a provider whose credential Runtime holds. Lab offers every entry, and starts only
 * one Runtime can start.
 */
export function canStartLabConversation(option: Pick<LabConversationOption, "parts" | "standIns">) {
  return option.standIns || option.parts.every(served);
}

/** A part Runtime cannot serve, with the credentials of its providers, any one of which serves it. */
export type LabMissingPart = Readonly<{ part: string; credentials: readonly string[] }>;

/** The parts that keep Runtime from starting the entry, each with its credentials; none when it can. */
export function labMissingParts(
  option: Pick<LabConversationOption, "parts" | "standIns">,
): readonly LabMissingPart[] {
  if (option.standIns) return [];

  return option.parts
    .filter((part) => !served(part))
    .map(({ part, providers }) => ({
      part,
      credentials: [...new Set(providers.map(({ credential }) => credential))],
    }));
}

/** The keys that would let Runtime start the entry, as the page names them: `A or B; C`. */
export function describeMissingCredentials(missing: readonly LabMissingPart[]): string {
  return [...new Set(missing.map(({ credentials }) => credentials.join(" or ")))].join("; ");
}

/**
 * The entry's provider for a part: the first registered, whose settings Lab's panel shows. None
 * when the entry has no such part.
 */
export function labPartProvider(
  option: Pick<LabConversationOption, "parts">,
  part: string,
): ProviderDeclaration | undefined {
  return option.parts.find((declared) => declared.part === part)?.providers[0];
}

/**
 * The languages Lab offers for the entry, as its providers declare them: each tag that every
 * provider declaring languages supports, whatever its case, in the first one's order.
 */
export function labLanguages(option: Pick<LabConversationOption, "parts">): readonly string[] {
  const declared = option.parts.flatMap(({ providers }) =>
    providers.flatMap(({ languages }) => (languages === undefined ? [] : [languages.supported])),
  );
  const [first = [], ...rest] = declared;

  return first.filter((tag) =>
    rest.every((supported) => supported.some((other) => other.toLowerCase() === tag.toLowerCase())),
  );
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
