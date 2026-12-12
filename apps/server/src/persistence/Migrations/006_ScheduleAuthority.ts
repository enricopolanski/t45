import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Existing schedules have no verifiable sponsor. Keep their definitions until an admin saves them. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE automations ADD COLUMN schedule_authority TEXT`;
});
