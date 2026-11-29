import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The run reports collection, empty: see `RUN_REPORTS`. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO collections (id, title, fields, primary_key_field_id, created_at, updated_at)
    SELECT 'run-reports', 'Run reports', '[{"id": "run_id", "label": "Run", "type": "text"}, {"id": "content", "label": "Report", "type": "text", "isMarkdown": true}]', 'run_id', at, at
    FROM (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at)
  `;
});
