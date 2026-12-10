import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Indexes ticket steps for O(1) step-to-ticket and assignee lookups without scanning and parsing
 * every ticket's JSON payload, and precomputes per-message cost/token columns on `chat_messages`
 * so run usage summaries never re-parse multi-megabyte message transcripts.
 */
const statements = [
  `CREATE TABLE ticket_steps (
    step_id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    assignee TEXT
  )`,
  `CREATE INDEX ticket_steps_ticket ON ticket_steps(ticket_id)`,
  `CREATE INDEX ticket_steps_assignee ON ticket_steps(assignee) WHERE assignee IS NOT NULL`,
  `CREATE OR REPLACE FUNCTION sync_ticket_steps_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM ticket_steps WHERE ticket_id = NEW.id;
    INSERT INTO ticket_steps (step_id, ticket_id, assignee)
    SELECT (s ->> 'id'), NEW.id, (s ->> 'assignee')
    FROM jsonb_array_elements(NEW.steps::jsonb) AS s
    WHERE (s ->> 'id') IS NOT NULL
    ON CONFLICT (step_id) DO UPDATE SET ticket_id = EXCLUDED.ticket_id, assignee = EXCLUDED.assignee;
    RETURN NEW;
  END;
  $$`,
  `CREATE TRIGGER ticket_steps_sync
    AFTER INSERT OR UPDATE OF steps ON tickets
    FOR EACH ROW EXECUTE FUNCTION sync_ticket_steps_fn()`,
  `INSERT INTO ticket_steps (step_id, ticket_id, assignee)
    SELECT (s ->> 'id'), t.id, (s ->> 'assignee')
    FROM tickets t, jsonb_array_elements(t.steps::jsonb) AS s
    WHERE (s ->> 'id') IS NOT NULL
    ON CONFLICT (step_id) DO UPDATE SET ticket_id = EXCLUDED.ticket_id, assignee = EXCLUDED.assignee`,

  `ALTER TABLE chat_messages
    ADD COLUMN cost DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN tokens_input DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN tokens_output DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN tokens_reasoning DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN tokens_cache_read DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN tokens_cache_write DOUBLE PRECISION NOT NULL DEFAULT 0`,
  `UPDATE chat_messages m
    SET cost = CASE WHEN jsonb_typeof(parsed.j -> 'cost') = 'number'
          THEN (parsed.j ->> 'cost')::double precision ELSE 0 END,
        tokens_input = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,input}') = 'number'
          THEN (parsed.j #>> '{tokens,input}')::double precision ELSE 0 END,
        tokens_output = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,output}') = 'number'
          THEN (parsed.j #>> '{tokens,output}')::double precision ELSE 0 END,
        tokens_reasoning = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,reasoning}') = 'number'
          THEN (parsed.j #>> '{tokens,reasoning}')::double precision ELSE 0 END,
        tokens_cache_read = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,cache,read}') = 'number'
          THEN (parsed.j #>> '{tokens,cache,read}')::double precision ELSE 0 END,
        tokens_cache_write = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,cache,write}') = 'number'
          THEN (parsed.j #>> '{tokens,cache,write}')::double precision ELSE 0 END
    FROM (
      SELECT chat_id, session_id, message_id, json::jsonb AS j
      FROM chat_messages
      WHERE json LIKE '%"cost"%' OR json LIKE '%"tokens"%'
    ) parsed
    WHERE m.chat_id = parsed.chat_id
      AND m.session_id = parsed.session_id
      AND m.message_id = parsed.message_id`,
] as const;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
});
