// Lab's database in tests: its migrations applied to an in-memory database, read through Effect SQL
// as Lab's Worker reads its D1 binding (worker/lab/persistence/labDatabase.ts). The test database
// is the D1 capability Lab's statements need (`prepare`, `bind`, `all`), not a D1 binding: Effect
// SQL reaches it through a connection that runs each statement as D1's client does, prepared,
// bound and read with `all()`, so nothing stands in for a binding it is not.
import { Effect, Layer, Stream } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { SqlClient, SqlError, Statement, type SqlConnection } from "effect/sql";
import type { D1DatabaseCapability } from "../../shared/persistence/runDiagnosticsD1.ts";

/**
 * One connection over a test database: each statement prepared, bound and read with `all()`, and a
 * statement the database refuses classified as SQLite's client classifies it.
 */
const connectionOver = (d1: D1DatabaseCapability): SqlConnection.Connection => {
  const rows = (sql: string, params: ReadonlyArray<unknown>) =>
    Effect.tryPromise({
      try: async () =>
        (
          await d1
            .prepare(sql)
            .bind(...params)
            .all()
        ).results,
      catch: (cause) =>
        SqlError.SqlError.make({
          reason: SqlError.classifySqliteError(cause, {
            message: "Failed to execute statement",
            operation: "execute",
          }),
        }),
    });

  const execute: SqlConnection.Connection["execute"] = (sql, params, transformRows) =>
    Effect.map(rows(sql, params), (all) =>
      transformRows === undefined ? all : transformRows(all),
    );

  const values: SqlConnection.Connection["executeValues"] = (sql, params) =>
    Effect.map(rows(sql, params), (all) => all.map((row) => Object.values(row)));

  return {
    execute,
    executeRaw: (sql, params) => execute(sql, params, undefined),
    executeStream: () => Stream.die("The test database streams no statement, as D1 streams none"),
    executeValues: values,
    executeValuesUnprepared: values,
    executeUnprepared: execute,
  };
};

/** Effect SQL over a test database, as Lab's Worker reads its database. */
export const testLabSql = (d1: D1DatabaseCapability) =>
  Layer.effect(
    SqlClient.SqlClient,
    SqlClient.make({
      driver: "d1",
      acquirer: Effect.succeed(connectionOver(d1)),
      compiler: Statement.makeCompilerSqlite(),
      transactionAcquirer: Effect.die("D1 has no transactions"),
      spanAttributes: [["db.system.name", "sqlite"]],
    }),
  ).pipe(Layer.provide(Reactivity.layer));

/** One program of Lab's statements over a test database, awaited; its failure rejects. */
export const runLab = <A, E>(
  d1: D1DatabaseCapability,
  program: Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> => Effect.runPromise(Effect.provide(program, testLabSql(d1)));

/** The `SqlClient` over a test database, as Lab's Worker gives its routes one. */
export const labSqlOver = (d1: D1DatabaseCapability) =>
  Effect.runSync(
    Effect.provide(
      Effect.map(SqlClient.SqlClient, (sql) => sql),
      testLabSql(d1),
    ),
  );

/** The `SqlClient` over a test database, for programs that take one. */
export const sqlClientOver = (d1: D1DatabaseCapability) =>
  Effect.runPromise(
    Effect.provide(
      Effect.map(SqlClient.SqlClient, (sql) => sql),
      testLabSql(d1),
    ),
  );
