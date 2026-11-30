import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Secret fields' values, apart from their records, which hold only their last characters; and the
 * API keys collection, empty: see `API_KEYS`. Until an admin adds keys, runs have none.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE collection_record_secrets (
    collection_id TEXT NOT NULL,
    key TEXT NOT NULL,
    field_id TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (collection_id, key, field_id),
    FOREIGN KEY (collection_id, key) REFERENCES collection_records (collection_id, key)
      ON UPDATE CASCADE ON DELETE CASCADE
  ) WITHOUT ROWID`;
  yield* sql`
    INSERT INTO collections (id, title, fields, primary_key_field_id, created_at, updated_at)
    SELECT 'api-keys', 'API keys', '[{"id": "key_name", "label": "Name", "type": "text"}, {"id": "provider", "label": "Provider", "type": "select", "options": ["anthropic", "openai", "opencode-go"]}, {"id": "api_key", "label": "Key", "type": "text", "isSecret": true}, {"id": "refusal", "label": "Refusal", "type": "text", "description": "Why a provider last refused this key. Runs skip the key until you clear this."}]', 'key_name', at, at
    FROM (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at)
  `;
});
