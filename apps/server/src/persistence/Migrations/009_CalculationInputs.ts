import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A record edit commits its recalculations, even if the server never receives the wakeup.
  yield* sql`CREATE FUNCTION schedule_calculations_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO pending_calculations (ticket_id)
        SELECT DISTINCT ticket_id FROM step_result_inputs
        WHERE collection_id = COALESCE(NEW.collection_id, OLD.collection_id)
          AND record_key IN (NEW.key, OLD.key) AND step_definition_id <> ''
        ORDER BY ticket_id
        ON CONFLICT (ticket_id) DO UPDATE SET revision = pending_calculations.revision + 1;
      RETURN NULL;
    END;
    $$`;
  yield* sql`CREATE TRIGGER schedule_calculations
    AFTER INSERT OR UPDATE OF field_values, key OR DELETE ON collection_records
    FOR EACH ROW EXECUTE FUNCTION schedule_calculations_fn()`;
  // The old queue was in memory. Reconcile open tickets against their saved input revisions.
  yield* sql`INSERT INTO pending_calculations (ticket_id)
    SELECT t.id FROM tickets t JOIN workflow_versions v ON v.id = t.workflow_version_id
    WHERE (t.status::jsonb ->> 'type') = 'open' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v.steps::jsonb) AS view
      WHERE view -> 'calculator' ->> 'kind' = 'script'
    ) ON CONFLICT DO NOTHING`;
});
