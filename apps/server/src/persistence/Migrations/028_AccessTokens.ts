import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The access tokens collection, empty: see `ACCESS_TOKENS`. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO collections (id, title, fields, primary_key_field_id, created_at, updated_at)
    VALUES (
      'access-tokens',
      'Access tokens',
      '[{"id": "token_name", "label": "Name", "type": "text"}, {"id": "actor_id", "label": "Acts as", "type": "text"}, {"id": "token_hash", "label": "Token hash", "type": "text"}]',
      'token_hash',
      ${now},
      ${now}
    )
  `;
});
