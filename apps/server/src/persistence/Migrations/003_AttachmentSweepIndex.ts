import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Partial index for `AttachmentRepository.sweep` so the 15-minute unheld-attachment cleanup reads
 * only unheld pending uploads instead of full-scanning millions of held collection/step files.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(
    `CREATE INDEX attachments_unheld_created_at
      ON attachments(created_at)
      WHERE step_id IS NULL AND collection_id IS NULL`,
  );
});
