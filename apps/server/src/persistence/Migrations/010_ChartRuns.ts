import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Runs of statechart automations. None has run so far, so there is nothing to carry over: a check
 * that passed kept no bundle, and is made again.
 */
const statements = [
  // The run is its actor, which is there first.
  `CREATE TABLE chart_runs (
    id TEXT PRIMARY KEY NOT NULL REFERENCES chart_actors(id) ON DELETE CASCADE,
    automation_id TEXT NOT NULL REFERENCES chart_automations(id),
    title TEXT NOT NULL,
    started_by_user_id TEXT NOT NULL REFERENCES users(id),
    ticket_id TEXT,
    step_id TEXT,
    is_automatic BOOLEAN NOT NULL,
    -- The data of what sets the statechart off, which its actor gets once the start is saved.
    input JSONB NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    CHECK ((ticket_id IS NULL) = (step_id IS NULL))
  )`,
  `CREATE INDEX chart_runs_automation ON chart_runs(automation_id, started_at)`,
  `CREATE INDEX chart_runs_step ON chart_runs(ticket_id, step_id) WHERE step_id IS NOT NULL`,
  // The files that a run was given, which its data names.
  `CREATE TABLE chart_run_files (
    run_id TEXT NOT NULL REFERENCES chart_runs(id) ON DELETE CASCADE,
    attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    PRIMARY KEY (run_id, attachment_id)
  )`,
  `CREATE INDEX chart_run_files_attachment ON chart_run_files(attachment_id)`,
  // The code as one module, there once it has passed its check.
  `ALTER TABLE chart_automations ADD COLUMN bundle TEXT`,
  `UPDATE chart_automations SET last_check = NULL`,
  // A chat in which an agent does the work of a program.
  `ALTER TABLE chat_origins ADD COLUMN program JSONB`,
  `ALTER TABLE chat_origins DROP CONSTRAINT chat_origins_check`,
  `ALTER TABLE chat_origins ADD CONSTRAINT chat_origins_check CHECK (
    num_nonnulls(owner_user_id, trigger, program) = 1
    AND (project_id IS NULL OR owner_user_id IS NOT NULL)
  )`,
  `ALTER TABLE workflow_notifications DROP CONSTRAINT workflow_notifications_kind_check`,
  `ALTER TABLE workflow_notifications ADD CONSTRAINT workflow_notifications_kind_check CHECK (
    kind IN ('to_do', 'automation_ended', 'automation_waiting', 'names_deactivated')
  )`,
  `CREATE INDEX chat_origins_program ON chat_origins((program ->> 'runId')) WHERE program IS NOT NULL`,
] as const;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of statements) yield* sql.unsafe(statement);
});
