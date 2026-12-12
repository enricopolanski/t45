import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE programs (
    id TEXT PRIMARY KEY,
    definition TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE program_executions (
    id TEXT PRIMARY KEY,
    ticket_id TEXT,
    step_id TEXT,
    slot TEXT,
    running BOOLEAN NOT NULL,
    chat_ids JSONB NOT NULL,
    pending_scripts BOOLEAN NOT NULL,
    state TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX program_executions_chats ON program_executions USING gin(chat_ids) WHERE running`;
  yield* sql`CREATE UNIQUE INDEX program_executions_slot ON program_executions(step_id, slot) WHERE running`;
  yield* sql`CREATE INDEX program_executions_ticket ON program_executions(ticket_id) WHERE running`;
  yield* sql`CREATE TABLE program_deliveries (
    id BIGSERIAL PRIMARY KEY,
    ticket_id TEXT NOT NULL,
    message TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX program_deliveries_ticket ON program_deliveries(ticket_id, id)`;
});
