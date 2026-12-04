// Lab's database in tests: its migrations applied to an in-memory database, read through Effect SQL
// as Lab's Worker reads its D1 binding (worker/lab/persistence/labDatabase.ts).
import * as D1Client from "@effect/sql-d1/D1Client";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import type { D1DatabaseCapability } from "../../shared/persistence/runDiagnosticsD1.ts";
import { createTestLabD1Database, type TestD1Options } from "../../shared/testing/d1.ts";

/** Effect SQL over a test database, as Lab's Worker reads its database. */
export const testLabSql = (d1: D1DatabaseCapability) =>
  D1Client.layer({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Effect SQL's D1 driver calls only `prepare`, `bind` and `all`, which the test database implements as D1 does.
    db: d1 as D1Client.D1ClientConfig["db"],
  }).pipe(Layer.orDie);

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

/** A fresh Lab database with its migrations applied, and the D1 handle it is read through. */
export function testLabDatabase(options: TestD1Options = {}) {
  const handle = createTestLabD1Database(options);

  return { d1: handle.d1, sql: labSqlOver(handle.d1), close: () => handle.close() };
}
