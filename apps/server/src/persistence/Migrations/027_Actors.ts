import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Allows agents alongside users across shared actor columns by removing `REFERENCES users(id)`
 * constraints, adds `agents.role`, and migrates command-log and trigger history to single-actor
 * IDs.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE agents_new (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, instructions TEXT NOT NULL,
    model TEXT NOT NULL, files TEXT NOT NULL DEFAULT '{}',
    network TEXT NOT NULL DEFAULT 'provider' CHECK (network IN ('provider', 'open')),
    is_conversational INTEGER NOT NULL DEFAULT 0, creator_user_id TEXT,
    is_published INTEGER NOT NULL DEFAULT 0 CHECK (is_published IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`;
  yield* sql`INSERT INTO agents_new (id, name, instructions, model, files, network,
      is_conversational, creator_user_id, is_published, status, role, created_at, updated_at)
    SELECT id, name, instructions, model, files, network, is_conversational, creator_user_id,
      is_published, status, 'member', created_at, updated_at FROM agents`;
  yield* sql`DROP TABLE agents`;
  yield* sql`ALTER TABLE agents_new RENAME TO agents`;
  yield* sql`CREATE UNIQUE INDEX agents_name ON agents(name COLLATE NOCASE)`;

  yield* sql`CREATE TABLE workflows_new (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
    creator_user_id TEXT NOT NULL,
    editor_user_ids TEXT NOT NULL, is_archived INTEGER NOT NULL
  )`;
  yield* sql`INSERT INTO workflows_new SELECT id, name, creator_user_id, editor_user_ids, is_archived FROM workflows`;
  yield* sql`DROP TABLE workflows`;
  yield* sql`ALTER TABLE workflows_new RENAME TO workflows`;

  yield* sql`CREATE TABLE step_members_new (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    step_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    PRIMARY KEY (project_id, step_id, actor_id)
  ) WITHOUT ROWID`;
  yield* sql`INSERT INTO step_members_new SELECT project_id, step_id, user_id FROM step_members`;
  yield* sql`DROP TABLE step_members`;
  yield* sql`ALTER TABLE step_members_new RENAME TO step_members`;
  yield* sql`CREATE INDEX step_members_actor ON step_members(actor_id)`;

  yield* sql`CREATE TABLE workflow_notifications_new (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('to_do', 'automation_ended', 'names_deactivated')),
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    step_id TEXT, read_at TEXT, created_at TEXT NOT NULL
  )`;
  yield* sql`INSERT INTO workflow_notifications_new
    SELECT id, user_id, kind, project_id, step_id, read_at, created_at FROM workflow_notifications`;
  yield* sql`DROP TABLE workflow_notifications`;
  yield* sql`ALTER TABLE workflow_notifications_new RENAME TO workflow_notifications`;
  yield* sql`CREATE INDEX workflow_notifications_user ON workflow_notifications(user_id, read_at, created_at)`;

  yield* sql`CREATE TABLE chat_origins_new (
    chat_id TEXT PRIMARY KEY NOT NULL REFERENCES chats(id),
    owner_user_id TEXT, project_id TEXT, trigger TEXT,
    CHECK ((owner_user_id IS NOT NULL AND trigger IS NULL)
        OR (owner_user_id IS NULL AND project_id IS NULL AND trigger IS NOT NULL))
  )`;
  yield* sql`INSERT INTO chat_origins_new
    SELECT chat_id, owner_user_id, project_id,
      CASE WHEN trigger IS NULL THEN NULL ELSE json_remove(json_set(trigger, '$.startedByActorId',
        CASE WHEN json_extract(trigger, '$.isAutomatic') = 1
          OR COALESCE(json_extract(trigger, '$.phase'), 1) >= 2 THEN NULL
          ELSE json_extract(trigger, '$.effectiveUserId') END), '$.effectiveUserId') END
    FROM chat_origins`;
  yield* sql`DROP TABLE chat_origins`;
  yield* sql`ALTER TABLE chat_origins_new RENAME TO chat_origins`;
  yield* sql`CREATE INDEX origins_owner ON chat_origins(owner_user_id) WHERE owner_user_id IS NOT NULL`;
  yield* sql`CREATE INDEX origins_step ON chat_origins(json_extract(trigger, '$.ticketId'), json_extract(trigger, '$.stepId')) WHERE trigger IS NOT NULL`;
  yield* sql`CREATE INDEX origins_automation ON chat_origins(json_extract(trigger, '$.type'), json_extract(trigger, '$.automationId')) WHERE trigger IS NOT NULL`;

  yield* sql`UPDATE command_log
    SET details = CASE
        WHEN user_id IS NOT NULL AND user_id != agent_id
        THEN json_set(details, '$.legacyAuthorityId', user_id) ELSE details END,
      user_id = agent_id,
      agent_id = NULL
    WHERE agent_id IS NOT NULL`;
});
