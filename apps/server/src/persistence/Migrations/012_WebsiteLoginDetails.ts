import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const FIELDS = [
  ["customer_number", "Customer number"],
  ["email_address", "E-mail"],
  ["login_notes", "Notes"],
] as const;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Before the session, which stays last. An admin may have added such a field already.
  for (const [id, label] of FIELDS)
    yield* sql`UPDATE collections
      SET fields = jsonb_insert(fields::jsonb, '{-1}',
        jsonb_build_object('id', ${id}::text, 'label', ${label}::text, 'type', 'text'))::text
      WHERE id = 'website-logins' AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(fields::jsonb) AS field WHERE field ->> 'id' = ${id})`;
});
