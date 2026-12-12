import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE chat_origins ADD COLUMN program_ids JSONB`;
  // A spawned execution survives a view change and keeps its address across visits.
  yield* sql`ALTER TABLE program_executions ADD COLUMN is_spawned BOOLEAN NOT NULL DEFAULT false`;
  yield* sql`UPDATE program_executions SET is_spawned = true
    WHERE ticket_id IS NOT NULL AND state::jsonb #>> '{target,isSpawned}' = 'true'`;
  yield* sql`CREATE UNIQUE INDEX program_spawned_slot ON program_executions(ticket_id, slot)
    WHERE running AND is_spawned`;
  yield* sql`CREATE INDEX program_history ON program_executions(ticket_id, step_id)`;
});
