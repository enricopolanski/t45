import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The run of the actor holds the files as well.
  yield* sql`CREATE TABLE chart_stuck_pages (
    actor_id TEXT PRIMARY KEY NOT NULL REFERENCES chart_actors(id) ON DELETE CASCADE,
    html_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    screenshot_id TEXT REFERENCES attachments(id) ON DELETE SET NULL
  )`;
});
