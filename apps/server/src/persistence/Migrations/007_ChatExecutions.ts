import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE chat_executions (
    id BIGSERIAL PRIMARY KEY,
    chat_id TEXT NOT NULL UNIQUE REFERENCES chats(id),
    queue_name TEXT,
    max_runs INTEGER,
    state TEXT NOT NULL CHECK (state IN ('queued', 'waiting', 'dispatched'))
  )`;
  yield* sql`CREATE INDEX chat_queue_running ON chat_executions (queue_name)
    WHERE state = 'dispatched'`;
  // Previously there was no dispatch record. Even a chat with no transcript might have used a tool.
  yield* sql`INSERT INTO chat_executions (chat_id, state)
    SELECT id, 'dispatched' FROM chats WHERE status = 'running' AND deleted_at IS NULL`;
  yield* sql`CREATE TABLE chat_ends (
    id BIGSERIAL PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id)
  )`;
  yield* sql`CREATE INDEX chat_ends_by_chat ON chat_ends (chat_id)`;
});
