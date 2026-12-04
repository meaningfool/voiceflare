/**
 * What a capability is (D25): something a design may ask of an execution, defined once in its
 * own module with a name, a version and the typed fields it adds, to the view per step or to
 * `speak`'s sources. A design requires capabilities by importing their modules; an execution
 * offers them; Start checks the pairing. Neither owns a capability, and the Lifecycle and the
 * Record never import one: a capability adds nothing they must understand.
 *
 * The types here compose a design's view and speech sources from the capabilities it requires,
 * so its types allow a capability's fields only when it requires that capability; the runtime
 * check of every view (X10) uses the same field schemas. Two capabilities may add the same view
 * field: the reply modes each bring one value of `replyMode`, and a design requiring both may
 * use either.
 *
 * Piece: capabilities
 * Implements: D25, D7, X10
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import { Result, Schema, SchemaIssue } from "effect";

/** The schemas of the view fields a capability adds, by field name. */
export type ViewFieldSchemas = Readonly<Record<string, Schema.Codec<unknown, unknown>>>;

/** A speech source a capability adds: tagged by its kind, as the model's own source is. */
export type SpeakSource = Readonly<{ kind: string }>;

export type Capability<
  Name extends string,
  Fields extends ViewFieldSchemas,
  Source extends SpeakSource | null,
> = Readonly<{
  name: Name;
  version: string;
  /** The fields it adds to the view, per step. */
  view: Fields;
  /** The source it adds to `speak`, if any. */
  speak: Source extends SpeakSource ? Schema.Codec<Source, unknown> : null;
}>;

export type AnyCapability = Capability<string, ViewFieldSchemas, SpeakSource | null>;

/** A view or a part of one, as an execution reads a capability's field from it. */
export type FieldBag = Readonly<Record<string, unknown>>;

type FieldsOf<C> = C extends Readonly<{ view: infer Fields }> ? Fields : never;

type FieldNamesOf<C> = C extends unknown ? keyof FieldsOf<C> & string : never;

type FieldValue<C, K extends string> = C extends unknown
  ? K extends keyof FieldsOf<C>
    ? FieldsOf<C>[K] extends Schema.Top
      ? FieldsOf<C>[K]["Type"]
      : never
    : never
  : never;

/** The view fields the given capabilities add, a field shared by several taking any of their values. */
export type ViewFieldsOf<Caps extends readonly AnyCapability[]> = {
  readonly [K in FieldNamesOf<Caps[number]>]: FieldValue<Caps[number], K>;
};

/** The names of the view fields the given capabilities add. */
export type ViewFieldNamesOf<Caps extends readonly AnyCapability[]> = FieldNamesOf<Caps[number]>;

/** The `speak` sources the given capabilities add. */
export type SpeakSourceOf<Caps extends readonly AnyCapability[]> = Caps[number] extends infer C
  ? C extends Readonly<{ speak: Schema.Codec<infer Source, unknown> }>
    ? Source
    : never
  : never;

/** The view field schemas of the given capabilities, merged by name: a shared field takes any. */
export function viewFieldSchemasOf(capabilities: readonly AnyCapability[]): ViewFieldSchemas {
  const byName = new Map<string, Schema.Codec<unknown, unknown>[]>();

  for (const capability of capabilities)
    for (const [name, schema] of Object.entries(capability.view))
      byName.set(name, [...(byName.get(name) ?? []), schema]);

  return Object.fromEntries(
    [...byName].map(([name, schemas]) => {
      const [only, ...others] = schemas;

      return [name, only !== undefined && others.length === 0 ? only : Schema.Union(schemas)];
    }),
  );
}

/** The `speak` source schemas the given capabilities add. */
export function speakSourceSchemasOf(
  capabilities: readonly AnyCapability[],
): readonly Schema.Codec<unknown, unknown>[] {
  return capabilities.flatMap((capability) =>
    capability.speak === null ? [] : [capability.speak],
  );
}

/** The required capabilities an execution does not offer, by name and version (D25). */
export function missingCapabilities(
  required: readonly AnyCapability[],
  offered: readonly AnyCapability[],
): readonly string[] {
  return required.flatMap((capability) =>
    offered.some(
      (candidate) => candidate.name === capability.name && candidate.version === capability.version,
    )
      ? []
      : [capability.name],
  );
}

const problemFormat = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * A value decoded by a strict schema, or the problems the schema found with it, each as its path
 * and the schema library's message, `whole` naming the value itself. A field the schema does not
 * declare is a problem (X10, D11).
 */
export function decodeStrictly<T, Value>(
  schema: Schema.Decoder<T>,
  value: Value,
  whole: string,
): Result.Result<T, readonly string[]> {
  return Result.mapError(
    Schema.decodeUnknownResult(schema, { errors: "all", onExcessProperty: "error" })(value),
    ({ issue }) =>
      problemFormat(issue).issues.map(({ path, message }) => {
        const where = (path ?? [])
          .map((segment) => String(typeof segment === "object" ? segment.key : segment))
          .join(".");

        return `${where === "" ? whole : where}: ${message}`;
      }),
  );
}

/** The problems a strict schema finds with what custom code returned; empty when it is valid. */
export function strictProblems<Value>(
  schema: Schema.Decoder<unknown>,
  value: Value,
  whole: string,
): readonly string[] {
  return Result.match(decodeStrictly(schema, value, whole), {
    onSuccess: () => [],
    onFailure: (problems) => problems,
  });
}
