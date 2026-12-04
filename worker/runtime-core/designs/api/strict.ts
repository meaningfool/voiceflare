/**
 * Strict decoding of what custom code returns or a caller sends: a design's input, its
 * proposals and its views. A field the schema does not declare is a problem (X10, D11).
 *
 * Piece: designs/api
 * Implements: X10, D11
 * Plan: ../../../../docs/plans/runtime-target-design.md#the-design-api
 */
import { Result, Schema, SchemaIssue } from "effect";

const problemFormat = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * A value decoded by a strict schema, or the problems the schema found with it, each as its path
 * and the schema library's message, `whole` naming the value itself.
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
