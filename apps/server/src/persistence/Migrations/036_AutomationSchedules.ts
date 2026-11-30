import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** An automation's schedule, its next run and its webhook's secret: none so far. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE automations ADD COLUMN schedule TEXT`;
  yield* sql`ALTER TABLE automations ADD COLUMN next_run_at TEXT`;
  yield* sql`ALTER TABLE automations ADD COLUMN webhook_token TEXT`;
});
