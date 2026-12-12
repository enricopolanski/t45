import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Existing automations keep sharing their phase agent's memberships until explicitly restricted. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE automations ADD COLUMN requires_membership SMALLINT NOT NULL DEFAULT 0
    CHECK (requires_membership IN (0, 1))`;
});
