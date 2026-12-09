import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Whether other agents' runs can start an automation; none can so far. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE automations ADD COLUMN is_startable_by_agents INTEGER NOT NULL DEFAULT 0
    CHECK (is_startable_by_agents IN (0, 1))`;
});
