import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Keeps each ticket step's definition id beside it in `ticket_steps`, so naming a step (as
 * notifications do) reads the index instead of parsing the ticket's steps.
 */
const statements = [
  `ALTER TABLE ticket_steps ADD COLUMN step_definition_id TEXT`,
  `CREATE OR REPLACE FUNCTION sync_ticket_steps_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM ticket_steps WHERE ticket_id = NEW.id;
    INSERT INTO ticket_steps (step_id, ticket_id, assignee, step_definition_id)
    SELECT (s ->> 'id'), NEW.id, (s ->> 'assignee'), (s ->> 'stepDefinitionId')
    FROM jsonb_array_elements(NEW.steps::jsonb) AS s
    WHERE (s ->> 'id') IS NOT NULL
    ON CONFLICT (step_id) DO UPDATE SET ticket_id = EXCLUDED.ticket_id,
      assignee = EXCLUDED.assignee, step_definition_id = EXCLUDED.step_definition_id;
    RETURN NEW;
  END;
  $$`,
  `UPDATE ticket_steps ts SET step_definition_id = s ->> 'stepDefinitionId'
    FROM tickets t, jsonb_array_elements(t.steps::jsonb) AS s
    WHERE t.id = ts.ticket_id AND (s ->> 'id') = ts.step_id`,
] as const;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
});
