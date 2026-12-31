import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Automations drawn as statecharts, with the code people provide for them. A new entity, so there is
 * nothing to carry over.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE chart_automations (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    blueprint TEXT NOT NULL,
    files TEXT NOT NULL,
    last_check TEXT,
    revision INTEGER NOT NULL,
    is_archived BOOLEAN NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
});
