import { Schema } from "effect";
import { usageDeclarationSchema } from "../../../src/browser/runtimeTerminalResult.ts";
import { serialized } from "../structs.ts";
import { resultWarningSchema } from "./resultWarnings.ts";

/** The catalog's formats refuse a field they do not name. */
const strict = { onExcessProperty: "error" } as const;

const name = Schema.NonEmptyString;
const version = Schema.Int.check(Schema.isGreaterThan(0));

export const conversationSelectionSchema = serialized(
  Schema.Struct({
    conversation: Schema.Struct({ id: name, version }),
    execution: Schema.Struct({ id: name, version }),
  }),
);

export type ConversationSelection = typeof conversationSelectionSchema.Type;

export const providerLedRealtimeSelection: ConversationSelection = Object.freeze({
  conversation: Object.freeze({ id: "provider-led", version: 1 }),
  execution: Object.freeze({ id: "realtime", version: 1 }),
});

/**
 * A credential's name, as its provider declares it and as Runtime reads it from its environment,
 * such as `OPENAI_API_KEY`.
 */
const credentialNameSchema = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/));

/** A list in which each item's key appears once. */
const uniqueBy = <A>(key: (item: A) => string, message: string) =>
  Schema.makeFilter((items: ReadonlyArray<A>) => new Set(items.map(key)).size === items.length, {
    message,
  });

/**
 * One part of a combination's execution, such as Realtime's model, and the providers
 * registered for it in their registered order: each with the credential it needs and whether
 * Runtime holds it. Runtime names a credential it holds, never its value. Any one provider whose
 * credential Runtime holds can serve the part.
 */
const executionPartSchema = Schema.Struct({
  part: name,
  providers: Schema.Array(
    Schema.Struct({ provider: name, credential: credentialNameSchema, held: Schema.Boolean }),
  ).check(
    Schema.isMinLength(1),
    uniqueBy(
      ({ provider }: { readonly provider: string }) => provider,
      "each provider appears once",
    ),
  ),
});

/**
 * Whether a combination can start on this Runtime: its execution's parts under this Runtime's
 * configuration, none when it is configured with stand-ins. It can start when each part has a
 * provider whose credential Runtime holds.
 */
const combinationAvailabilitySchema = Schema.Struct({
  parts: Schema.Array(executionPartSchema).check(
    uniqueBy(({ part }: { readonly part: string }) => part, "each part appears once"),
  ),
});

export type CombinationAvailability = typeof combinationAvailabilitySchema.Type;

export const conversationCatalogSchema = Schema.Struct({
  selections: Schema.Array(
    Schema.Struct({
      id: name,
      version,
      name,
      selection: conversationSelectionSchema,
      connectionProfiles: Schema.Array(name),
      inputContract: name,
      /** The usage entries this combination can report, declared by its providers. */
      usage: Schema.Array(usageDeclarationSchema),
      /**
       * The result warnings this combination's execution may attach, declared next to its code;
       * Runtime's own warnings, `runtimeWarnings`, are the same for every combination.
       */
      warnings: Schema.Array(resultWarningSchema),
      availability: combinationAvailabilitySchema,
    }),
  ),
});

export type ConversationCatalog = typeof conversationCatalogSchema.Type;

/**
 * A provider key's name, such as `OPENAI_API_KEY`: the credential an execution's provider needs,
 * as Runtime's stack binds it and its catalog names it.
 */
export type ProviderKeyName = `${string}_API_KEY`;

/** Provider keys as text, by name; an unset one is absent. */
export type ProviderKeys = Readonly<{ [Name in ProviderKeyName]?: string | undefined }>;

/**
 * The refusal of a combination that cannot start because Runtime lacks credentials its providers
 * need: `missing_credentials:` followed by their names, comma-separated, such as
 * `missing_credentials:SONIOX_API_KEY`.
 */
export function missingCredentialsRefusal(names: readonly string[]): string {
  return `missing_credentials:${names.join(",")}`;
}

const missingCredentialsRefusalSchema = Schema.String.check(
  Schema.isPattern(/^missing_credentials:[A-Z][A-Z0-9_]*(,[A-Z][A-Z0-9_]*)*$/),
);

export const isMissingCredentialsRefusal: (code: string) => boolean = Schema.is(
  missingCredentialsRefusalSchema,
);

/**
 * Runtime's catalog check of a selection's agent input, and of the execution settings the
 * Start will carry, asked before any Run starts (`checkConversationInput`). Runtime answers when
 * the selected Conversation accepts the input, its execution can prepare the settings and the
 * combination can start, or refuses with one of `conversationInputRefusals` or a
 * `missingCredentialsRefusal`.
 */
const conversationInputCheckSchema = Schema.Struct({
  selection: conversationSelectionSchema,
  agentInput: Schema.MutableJson,
  /** The Start's execution settings, opaque here: only the selected execution reads them. */
  executionSettings: Schema.optional(Schema.MutableJson),
});

export type ConversationInputCheck = typeof conversationInputCheckSchema.Type;

export const decodeConversationInputCheck = Schema.decodeUnknownSync(
  serialized(conversationInputCheckSchema),
  strict,
);

export const conversationInputRefusals = [
  "conversation_selection_unavailable",
  "invalid_conversation_input",
  "invalid_execution_settings",
] as const;

const decodeConversationInputRefusalBody = Schema.decodeUnknownSync(
  serialized(
    Schema.Struct({
      error: Schema.Union([
        Schema.Literals(conversationInputRefusals),
        missingCredentialsRefusalSchema,
      ]),
    }),
  ),
  strict,
);

/** The code of Runtime's refusal of a selection's agent input. */
export const decodeConversationInputRefusal = (body: unknown) =>
  decodeConversationInputRefusalBody(body).error;
