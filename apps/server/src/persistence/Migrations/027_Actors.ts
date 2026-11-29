import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Allows agents alongside users across shared actor columns by removing `REFERENCES users(id)`
 * constraints, adds `agents.role`, migrates trigger history to single-actor IDs, and makes the
 * agents of step automations members of the steps they run on.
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
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member'))
  )`;
  yield* sql`INSERT INTO agents_new SELECT *, 'member' FROM agents`;
  yield* sql`DROP TABLE agents`;
  yield* sql`ALTER TABLE agents_new RENAME TO agents`;
  yield* sql`CREATE UNIQUE INDEX agents_name ON agents(name COLLATE NOCASE)`;

  yield* sql`CREATE TABLE workflows_new (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
    creator_user_id TEXT NOT NULL,
    editor_user_ids TEXT NOT NULL, is_archived INTEGER NOT NULL
  )`;
  yield* sql`INSERT INTO workflows_new SELECT * FROM workflows`;
  yield* sql`DROP TABLE workflows`;
  yield* sql`ALTER TABLE workflows_new RENAME TO workflows`;

  yield* sql`CREATE TABLE step_members_new (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    step_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (project_id, step_id, user_id)
  ) WITHOUT ROWID`;
  yield* sql`INSERT INTO step_members_new SELECT * FROM step_members`;
  yield* sql`DROP TABLE step_members`;
  yield* sql`ALTER TABLE step_members_new RENAME TO step_members`;
  yield* sql`CREATE INDEX step_members_user ON step_members(user_id)`;
  // Agents ran on steps with their starter's access; they now work on them as members.
  yield* sql`INSERT OR IGNORE INTO step_members (project_id, step_id, user_id)
    SELECT p.id, json_extract(top.value, '$.id'), runner.agent_id
    FROM projects p
    JOIN workflow_versions v ON v.id = p.workflow_version_id OR v.id IN (SELECT workflow_version_id
      FROM tickets WHERE project_id = p.id AND json_extract(status, '$.type') = 'open')
    JOIN json_each(v.steps) top
    JOIN json_tree(top.value) node ON node.path LIKE '%.automationIds'
    JOIN (SELECT id, agent_id FROM automations UNION SELECT a.id, json_extract(phase.value, '$.agentId')
      FROM automations a, json_each(a.next_phases) phase) runner ON runner.id = node.atom`;

  yield* sql`CREATE TABLE workflow_notifications_new (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('to_do', 'automation_ended', 'names_deactivated')),
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    step_id TEXT, read_at TEXT, created_at TEXT NOT NULL
  )`;
  yield* sql`INSERT INTO workflow_notifications_new SELECT * FROM workflow_notifications`;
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
    SELECT chat_id, owner_user_id, project_id, json_remove(json_set(trigger, '$.startedByActorId',
        json_extract(trigger, '$.effectiveUserId')), '$.effectiveUserId')
    FROM chat_origins`;
  yield* sql`DROP TABLE chat_origins`;
  yield* sql`ALTER TABLE chat_origins_new RENAME TO chat_origins`;
  yield* sql`CREATE INDEX origins_owner ON chat_origins(owner_user_id) WHERE owner_user_id IS NOT NULL`;
  yield* sql`CREATE INDEX origins_step ON chat_origins(json_extract(trigger, '$.ticketId'), json_extract(trigger, '$.stepId')) WHERE trigger IS NOT NULL`;
  yield* sql`CREATE INDEX origins_automation ON chat_origins(json_extract(trigger, '$.type'), json_extract(trigger, '$.automationId')) WHERE trigger IS NOT NULL`;
});
