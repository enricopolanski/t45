import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Run reports also come in German and Italian; the reports written so far have only English. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE collections SET
      fields = json_insert(fields, '$[#]',
        json('{"id": "content_de", "label": "Report (German)", "type": "text", "isMarkdown": true}'),
        '$[#]',
        json('{"id": "content_it", "label": "Report (Italian)", "type": "text", "isMarkdown": true}')),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = 'run-reports'
  `;
});
