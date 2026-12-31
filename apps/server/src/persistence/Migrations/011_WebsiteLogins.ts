import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const FIELDS = `[
  {"id": "login_name", "label": "Name", "type": "text", "description": "What statecharts call it."},
  {"id": "website", "label": "Website", "type": "url", "description": "Where it signs in. The browser enters the password nowhere else."},
  {"id": "username", "label": "Username", "type": "text"},
  {"id": "password", "label": "Password", "type": "text", "isSecret": true},
  {"id": "session", "label": "Session", "type": "text", "isSecret": true, "description": "What keeps the browser signed in. T45 writes it."}
]`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO collections (id, title, fields, primary_key_field_id, created_at, updated_at)
    SELECT 'website-logins', 'Website logins', ${FIELDS}, 'login_name', now_iso, now_iso
    FROM to_char(timezone('UTC', now()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') now_iso`;
});
