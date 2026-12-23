import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE data_types (
    name TEXT PRIMARY KEY NOT NULL,
    description TEXT NOT NULL,
    schema JSONB NOT NULL
  )`;
});
