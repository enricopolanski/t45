import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** An agent's fallback and last resort models: none, and DeepSeek on OpenCode Go, for those so far. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE agents ADD COLUMN fallback_model TEXT`;
  yield* sql`ALTER TABLE agents ADD COLUMN last_resort_model TEXT NOT NULL
    DEFAULT 'opencode-go/deepseek-v4.1-flash'`;
});
