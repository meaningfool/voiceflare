/**
 * Struct shapes Effect Schema's own options cannot give one object inside a larger decode: an
 * object read from its own fields only, and an object that refuses a field it does not declare
 * while the decode around it ignores the fields its own contract leaves out; and raw data read as
 * its JSON copy.
 */
import { Effect, Schema, SchemaGetter, SchemaIssue } from "effect";

/**
 * Raw data as JSON serialization copies it: only own enumerable fields, at every depth, without
 * those whose value is undefined. A value with no JSON form, such as `undefined`, a cycle or a
 * bigint, fails.
 */
const SerializedJson = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.Json, {
    decode: SchemaGetter.transformEffect((value: unknown) =>
      Effect.try({
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: JSON.parse of JSON.stringify's output returns only JSON values.
        try: () => JSON.parse(JSON.stringify(value)) as Schema.Json,
        catch: () => new SchemaIssue.InvalidValue({ message: "Expected a JSON value" }, value),
      }),
    ),
    encode: SchemaGetter.passthrough(),
  }),
);

/**
 * `schema` read from the JSON copy of raw data: a contract that structured data crosses as it
 * would cross as JSON, so an inherited field, or one whose value is undefined, is never read.
 */
export function serialized<S extends Schema.Top>(schema: S) {
  return SerializedJson.pipe(Schema.decodeTo(schema));
}

/**
 * An object's own fields, copied: an inherited field is not part of the copy, so it never
 * satisfies the contract the copy is then decoded with.
 */
export const OwnFields = Schema.Record(Schema.String, Schema.Unknown);

/**
 * A struct read from an object's own fields only, as `JSON.parse` would have given them: an
 * inherited field is neither read nor refused. A nested object that must be read the same way
 * is an `ownStruct` too.
 */
export function ownStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return OwnFields.pipe(Schema.decodeTo(Schema.Struct(fields)));
}

/**
 * A struct read from an object's own fields that refuses any field it does not declare, whatever
 * the decode around it does with fields its own contract leaves out.
 */
export function closedStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return OwnFields.check(
    Schema.makeFilter((record) =>
      Object.keys(record).flatMap((key) =>
        Object.hasOwn(fields, key) ? [] : [{ path: [key], issue: "Expected no excess property" }],
      ),
    ),
  ).pipe(Schema.decodeTo(Schema.Struct(fields)));
}
