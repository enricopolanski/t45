import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The ticket step a conversation is held on; none for the others. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE chat_origins ADD COLUMN step_id TEXT`;
  yield* sql`CREATE INDEX origins_owner_step ON chat_origins(owner_user_id, step_id) WHERE step_id IS NOT NULL`;
});
