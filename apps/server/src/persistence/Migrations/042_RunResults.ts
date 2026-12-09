import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The JSON Schema of what an automation's runs return, the result each run returned, and a lookup
 * of webhook runs by the reference their caller gave them.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE automations ADD COLUMN result_schema TEXT`;
  yield* sql`ALTER TABLE chat_origins ADD COLUMN result TEXT`;
  yield* sql`CREATE INDEX origins_reference ON chat_origins(json_extract(trigger, '$.reference'))
    WHERE json_extract(trigger, '$.reference') IS NOT NULL`;
});
