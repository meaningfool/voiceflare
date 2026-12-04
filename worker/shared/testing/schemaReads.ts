/**
 * How the test compositions read what a probe answers or a record holds: with the Effect
 * Schema they declare for it, as `schema.pipe(read)(value)`. A read that does not decode throws,
 * failing the test.
 */
import { Schema } from "effect";

/** The value as `schema` decodes it; throws when it does not. */
export const read = <S extends Schema.Decoder<unknown>>(schema: S) =>
  Schema.decodeUnknownSync(schema);

/** An object with the given fields, its other fields kept as they are. */
export const loose = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);
