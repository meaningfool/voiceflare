/**
 * What every execution's settings share in Runtime's catalog: their JSON Schema, generated from
 * the Effect Schema the execution decodes a Start's settings with, so that what the catalog
 * publishes and what a Start may send never drift apart. The execution decodes strictly, refusing
 * a field its settings do not declare, so the JSON Schema refuses one too
 * (`additionalProperties: false`).
 *
 * Piece: host
 * Implements: none
 * I/O: none
 */
import { Schema } from "effect";

/** A JSON object, such as a JSON Schema, or the settings it describes. */
export type JsonObject = Readonly<Record<string, Schema.Json>>;

/**
 * Settings' JSON Schema as the catalog publishes it: an object whose fields are its properties,
 * every one required, and no other field allowed, with the definitions its references point to.
 */
const StrictSettingsSchema = Schema.Struct({
  type: Schema.Literal("object"),
  properties: Schema.Record(Schema.String, Schema.Json),
  required: Schema.Array(Schema.String),
  additionalProperties: Schema.Literal(false),
  $defs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});

const decodeStrictSettingsSchema = Schema.decodeUnknownSync(StrictSettingsSchema, {
  onExcessProperty: "error",
});

/**
 * The strict JSON Schema (draft 2020-12) of the settings `schema` decodes: the document's schema
 * itself, with its definitions under `$defs`, where its references point, when it has any. Settings
 * that are not a strict object, every field required, are a defect.
 */
export function settingsJsonSchema(schema: Schema.Top): JsonObject {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  const strict = decodeStrictSettingsSchema(
    Object.keys(document.definitions).length === 0
      ? document.schema
      : { ...document.schema, $defs: document.definitions },
  );

  if (
    Object.keys(strict.properties).length !== strict.required.length ||
    !Object.keys(strict.properties).every((field) => strict.required.includes(field))
  )
    throw new Error("an execution's settings require every field they declare");

  return strict;
}
