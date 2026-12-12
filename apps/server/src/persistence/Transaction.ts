import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

/** Roll back on any failure. Commands expose their domain refusals, SQL failures are defects. */
export const transactionFor =
  (sql: SqlClient) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die }));
