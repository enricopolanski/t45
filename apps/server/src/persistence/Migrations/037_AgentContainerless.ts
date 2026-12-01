import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Whether an agent's runs skip the container; every agent keeps its container so far. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE agents ADD COLUMN is_containerless INTEGER NOT NULL DEFAULT 0
    CHECK (is_containerless IN (0, 1))`;
});
