// Lab's database (`LabDb`), through Effect SQL (#1328). Lab's Worker and its startup-deadline object
// build the `SqlClient` over the D1 binding they yield (worker/lab.ts,
// worker/lab/labStartupDeadline.ts); tests build one over an in-memory database
// (worker/lab/testing/labDatabase.ts). Each statement is SQLite as D1 runs it; a row it returns is
// stored state, decoded with its schema where it is read.
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

/** Lab's database refused or failed a statement, or returned a row its schema refuses. */
export class LabDatabaseUnavailable extends Data.TaggedError("LabDatabaseUnavailable")<{
  readonly reason: string;
}> {}

/** A program of Lab's statements, over Lab's database. */
export type LabStatements<A> = Effect.Effect<A, LabDatabaseUnavailable, SqlClient.SqlClient>;

/**
 * Runs a program of Lab's statements over `sql`, in a scope of its own, which Alchemy's D1 client
 * connects its statements in.
 */
export const overLabDatabase =
  (sql: SqlClient.SqlClient) =>
  <A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>): Effect.Effect<A, E> =>
    Effect.scoped(Effect.provideService(program, SqlClient.SqlClient, sql));

/** The rows `statement` returns, run with `params`, before decoding. */
const execute = (statement: string, params: readonly unknown[]) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement, params)).pipe(
    Effect.mapError(() => new LabDatabaseUnavailable({ reason: "lab_statement_failed" })),
  );

/** Every row `statement` returns, each decoded with `row`. */
export const selectRows = <S extends Schema.Decoder<unknown>>(
  row: S,
  statement: string,
  params: readonly unknown[],
): LabStatements<ReadonlyArray<S["Type"]>> => {
  // A row's own columns, and no others, make it: a copy drops anything inherited.
  const decodeRows = Schema.decodeUnknownEffect(Schema.Array(row), { onExcessProperty: "error" });

  return Effect.flatMap(execute(statement, params), (rows) =>
    decodeRows(rows.map((stored) => ({ ...stored }))).pipe(
      Effect.mapError(() => new LabDatabaseUnavailable({ reason: "invalid_lab_row" })),
    ),
  );
};

/** The first row `statement` returns, decoded with `row`, or null when it returns none. */
export const selectFirst = <S extends Schema.Decoder<unknown>>(
  row: S,
  statement: string,
  params: readonly unknown[],
): LabStatements<S["Type"] | null> =>
  Effect.map(selectRows(row, statement, params), (rows) => rows[0] ?? null);

/** Runs a write; the rows it returns with `RETURNING` count the rows it changed. */
export const write = (statement: string, params: readonly unknown[]): LabStatements<number> =>
  Effect.map(execute(statement, params), (rows) => rows.length);
