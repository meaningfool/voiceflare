import { Predicate, Result, Schema, SchemaIssue } from "effect";
import { usageDeclarationSchema } from "../../../src/browser/runtimeTerminalResult.ts";
import { serialized } from "../structs.ts";
import {
  invalidLanguageRefusal,
  languageRefusalSchema,
  languageTagSchema,
  providerLanguagesSchema,
} from "./languages.ts";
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

/** A JSON object, such as a JSON Schema or the settings it describes. */
const jsonObjectSchema = Schema.Record(Schema.String, Schema.Json);

/**
 * One provider registered for a part: the credential it needs and whether Runtime holds it, named
 * and never valued; its settings as a strict JSON Schema (draft 2020-12, refusing a field it does
 * not name), generated from the Effect Schema the execution decodes them with; settings it
 * recommends to start from; and the languages it supports, for a provider that hears or speaks.
 */
const providerDeclarationSchema = Schema.Struct({
  provider: name,
  credential: credentialNameSchema,
  held: Schema.Boolean,
  settingsSchema: jsonObjectSchema,
  recommended: jsonObjectSchema,
  languages: Schema.optionalKey(providerLanguagesSchema),
});

export type ProviderDeclaration = typeof providerDeclarationSchema.Type;

/**
 * One part of a combination's execution, such as Realtime's model, and the providers registered
 * for it in their registered order. Any one provider whose credential Runtime holds can serve the
 * part.
 */
const executionPartSchema = Schema.Struct({
  part: name,
  providers: Schema.Array(providerDeclarationSchema).check(
    Schema.isMinLength(1),
    uniqueBy(
      ({ provider }: { readonly provider: string }) => provider,
      "each provider appears once",
    ),
  ),
});

export type ExecutionPartDeclaration = typeof executionPartSchema.Type;

/**
 * The Start's execution settings, whole: their strict JSON Schema, composed from the parts'
 * providers' settings, and the settings the providers recommend, which a Start may send as they
 * are.
 */
const executionSettingsDeclarationSchema = Schema.Struct({
  schema: jsonObjectSchema,
  recommended: jsonObjectSchema,
});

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
      /**
       * The execution's parts, always, each with its providers, their credentials, their settings
       * and their languages, whatever credentials Runtime holds.
       */
      parts: Schema.Array(executionPartSchema).check(
        Schema.isMinLength(1),
        uniqueBy(({ part }: { readonly part: string }) => part, "each part appears once"),
      ),
      /**
       * Whether Runtime runs the combination on stand-ins, which need no credential: only a local
       * or test Runtime does. On stand-ins it can start whatever credentials it holds; otherwise
       * when each part has a provider whose credential Runtime holds.
       */
      standIns: Schema.Boolean,
      executionSettings: executionSettingsDeclarationSchema,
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
 * Runtime's catalog check of a selection's agent input, and of the execution settings and the
 * language the Start will carry, asked before any Run starts (`checkConversationInput`). Runtime
 * answers when the selected Conversation accepts the input, its execution can prepare the settings
 * and supports the language, and the combination can start, or refuses with one of
 * `conversationInputRefusals`, a language refusal or a `missingCredentialsRefusal`.
 */
const conversationInputCheckSchema = Schema.Struct({
  selection: conversationSelectionSchema,
  agentInput: Schema.MutableJson,
  /**
   * The Start's execution settings, every one its execution declares, opaque here: only the
   * selected execution reads them.
   */
  executionSettings: Schema.MutableJson,
  /** The Start's language tag, whose support only the selected execution decides. */
  language: languageTagSchema,
});

export type ConversationInputCheck = typeof conversationInputCheckSchema.Type;

/** The refusal of a check Runtime cannot read: its settings, its language, or the check itself. */
type InputCheckDecodeRefusal =
  | "invalid_conversation_input_check"
  | "invalid_execution_settings"
  | typeof invalidLanguageRefusal;

const decodeInputCheck = Schema.decodeUnknownResult(serialized(conversationInputCheckSchema), {
  ...strict,
  errors: "all",
});

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/** The first field an issue is at, or none for the check itself. */
function issueField(
  path: ReadonlyArray<PropertyKey | Readonly<{ key: PropertyKey }>> | undefined,
): PropertyKey | undefined {
  const [first] = path ?? [];

  return Predicate.isObject(first) ? first.key : first;
}

/**
 * A check as Runtime reads it, or why it refuses it: missing or unreadable settings as
 * `invalid_execution_settings`, a missing or malformed language as `invalid_language`, as Start
 * refuses them, and any other fault as `invalid_conversation_input_check`.
 */
export function decodeConversationInputCheck(
  value: unknown,
): Result.Result<ConversationInputCheck, InputCheckDecodeRefusal> {
  const decoded = decodeInputCheck(value);

  if (Result.isSuccess(decoded)) return Result.succeed(decoded.success);
  const fields = formatIssues(decoded.failure.issue).issues.map(({ path }) => issueField(path));

  if (fields.some((field) => field !== "executionSettings" && field !== "language"))
    return Result.fail("invalid_conversation_input_check");

  return Result.fail(
    fields.includes("executionSettings") ? "invalid_execution_settings" : invalidLanguageRefusal,
  );
}

export const conversationInputRefusals = [
  "conversation_selection_unavailable",
  "invalid_conversation_input",
  "invalid_execution_settings",
  invalidLanguageRefusal,
] as const;

const decodeConversationInputRefusalBody = Schema.decodeUnknownSync(
  serialized(
    Schema.Struct({
      error: Schema.Union([
        Schema.Literals(conversationInputRefusals),
        languageRefusalSchema,
        missingCredentialsRefusalSchema,
      ]),
    }),
  ),
  strict,
);

/** The code of Runtime's refusal of a selection's agent input. */
export const decodeConversationInputRefusal = (body: unknown) =>
  decodeConversationInputRefusalBody(body).error;
