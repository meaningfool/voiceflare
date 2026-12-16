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

/**
 * The provider the page chose for each of an entry's parts, by part, such as Cascade's
 * `{ speechInput: "gradium" }`. A part it names no provider for may run on any of its providers.
 */
export type LabChosenProviders = Readonly<Partial<Record<string, string>>>;

/** The part's providers the page may run it on: the one chosen, or any when none is. */
const candidates = (part: ExecutionPartDeclaration, chosen: LabChosenProviders) => {
  const name = chosen[part.part];

  return name === undefined
    ? part.providers
    : part.providers.filter(({ provider }) => provider === name);
};

/** Whether Runtime holds the credential of one of the part's providers the page may run it on. */
const served = (part: ExecutionPartDeclaration, chosen: LabChosenProviders) =>
  candidates(part, chosen).some(({ held }) => held);

/**
 * Whether Runtime reports it can start the entry: it runs on stand-ins, or each part of its
 * execution has a provider whose credential Runtime holds, the one chosen when the page chose
 * one. Lab offers every entry, and starts only one Runtime can start.
 */
export function canStartLabConversation(
  option: Pick<LabConversationOption, "parts" | "standIns">,
  chosen: LabChosenProviders = {},
) {
  return option.standIns || option.parts.every((part) => served(part, chosen));
}

/** A part Runtime cannot serve, with the credentials of its providers, any one of which serves it. */
export type LabMissingPart = Readonly<{ part: string; credentials: readonly string[] }>;

/**
 * The parts that keep Runtime from starting the entry, each with its credentials, the chosen
 * provider's alone when the page chose one; none when it can.
 */
export function labMissingParts(
  option: Pick<LabConversationOption, "parts" | "standIns">,
  chosen: LabChosenProviders = {},
): readonly LabMissingPart[] {
  if (option.standIns) return [];

  return option.parts
    .filter((part) => !served(part, chosen))
    .map((part) => ({
      part: part.part,
      credentials: [...new Set(candidates(part, chosen).map(({ credential }) => credential))],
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
  return labPartProviders(option, part)[0];
}

/** The entry's providers for a part, in the catalog's order; none when it has no such part. */
export function labPartProviders(
  option: Pick<LabConversationOption, "parts">,
  part: string,
): readonly ProviderDeclaration[] {
  return option.parts.find((declared) => declared.part === part)?.providers ?? [];
}

/**
 * The languages Lab offers for the entry, as its providers declare them: each tag that every
 * provider declaring languages supports, whatever its case, in the first one's order. Of a part
 * whose provider the page chose, only that provider's count.
 */
export function labLanguages(
  option: Pick<LabConversationOption, "parts">,
  chosen: LabChosenProviders = {},
): readonly string[] {
  const declared = option.parts.flatMap((part) =>
    candidates(part, chosen).flatMap(({ languages }) =>
      languages === undefined ? [] : [languages.supported],
    ),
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
