import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The queue an automation's runs wait in, as JSON; none so far. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE automations ADD COLUMN run_queue TEXT`;
});
