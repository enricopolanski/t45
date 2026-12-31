import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Conversations held on a statechart automation. No conversation so far is, so all keep null. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE chat_origins ADD COLUMN chart_automation_id TEXT`;
  yield* sql`CREATE INDEX origins_owner_chart_automation
    ON chat_origins(owner_user_id, chart_automation_id) WHERE chart_automation_id IS NOT NULL`;
});
