import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The access tokens collection, empty: see `ACCESS_TOKENS`. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO collections (id, title, fields, primary_key_field_id, created_at, updated_at)
    SELECT 'access-tokens', 'Access tokens', '[{"id": "actor_id", "label": "Acts as", "type": "text"}, {"id": "token_hash", "label": "Token hash", "type": "text"}]', 'token_hash', at, at
    FROM (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at)
  `;
});
