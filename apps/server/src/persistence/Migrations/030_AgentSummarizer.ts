import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Whether a summarizer follows an agent's runs; off for every agent so far. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE agents ADD COLUMN has_summarizer INTEGER NOT NULL DEFAULT 0
    CHECK (has_summarizer IN (0, 1))`;
});
