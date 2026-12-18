import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const NOW_ISO = `to_char(timezone('UTC', now()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const STATEMENTS: ReadonlyArray<string> = [
  // Organization, users, and sessions
  `CREATE TABLE organizations (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT,
    avatar_color TEXT NOT NULL DEFAULT 'slate',
    avatar_image BYTEA,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `INSERT INTO organizations (id, name, created_at, updated_at)
    VALUES ('organization', NULL, ${NOW_ISO}, ${NOW_ISO})`,

  `CREATE TABLE users (
    id TEXT PRIMARY KEY NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'deactivated')),
    email TEXT NOT NULL,
    display_name TEXT NOT NULL,
    avatar_color TEXT NOT NULL DEFAULT 'slate',
    avatar_image BYTEA,
    locale TEXT CHECK (locale IN ('en', 'de', 'it')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE auth_sessions (
    session_id TEXT PRIMARY KEY NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id),
    expires_at TEXT NOT NULL
  )`,
  `CREATE INDEX idx_auth_sessions_user_id ON auth_sessions(user_id)`,

  // Capabilities, skills, agents, automations
  `CREATE TABLE capabilities (
    id TEXT PRIMARY KEY NOT NULL,
    definition TEXT NOT NULL
  )`,

  `CREATE TABLE skills (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    content TEXT NOT NULL,
    files TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE agents (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    instructions TEXT NOT NULL,
    model TEXT NOT NULL,
    fallback_model TEXT,
    last_resort_model TEXT NOT NULL DEFAULT 'opencode-go/deepseek-v4.1-flash',
    files TEXT NOT NULL DEFAULT '{}',
    network TEXT NOT NULL DEFAULT 'provider' CHECK (network IN ('provider', 'open')),
    is_conversational SMALLINT NOT NULL DEFAULT 0 CHECK (is_conversational IN (0, 1)),
    has_summarizer SMALLINT NOT NULL DEFAULT 0 CHECK (has_summarizer IN (0, 1)),
    is_containerless SMALLINT NOT NULL DEFAULT 0 CHECK (is_containerless IN (0, 1)),
    creator_user_id TEXT,
    is_published SMALLINT NOT NULL DEFAULT 0 CHECK (is_published IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX agents_name ON agents(LOWER(name))`,

  `CREATE TABLE agent_capabilities (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    capability_id TEXT NOT NULL REFERENCES capabilities(id),
    PRIMARY KEY (agent_id, capability_id)
  )`,

  `CREATE TABLE agent_skills (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
    PRIMARY KEY (agent_id, skill_id)
  )`,

  `CREATE TABLE automations (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    step_context TEXT NOT NULL DEFAULT 'included' CHECK (step_context IN ('included', 'on_demand')),
    agent_id TEXT NOT NULL REFERENCES agents(id),
    first_phase_title TEXT,
    next_phases TEXT,
    schedule TEXT,
    next_run_at TEXT,
    webhook_token TEXT,
    is_startable_by_agents SMALLINT NOT NULL DEFAULT 0 CHECK (is_startable_by_agents IN (0, 1)),
    result_schema TEXT,
    run_queue TEXT,
    is_archived SMALLINT NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // Collections and built-in seeded collections
  `CREATE TABLE collections (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    fields TEXT NOT NULL,
    primary_key_field_id TEXT NOT NULL,
    member_user_ids TEXT NOT NULL DEFAULT '[]',
    column_order TEXT NOT NULL DEFAULT '[]',
    layout JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_published SMALLINT NOT NULL DEFAULT 0 CHECK (is_published IN (0, 1)),
    extension JSONB,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `INSERT INTO collections (id, title, fields, primary_key_field_id, created_at, updated_at)
    VALUES
      ('access-tokens', 'Access tokens',
        '[{"id": "actor_id", "label": "Acts as", "type": "text"}, {"id": "token_hash", "label": "Token hash", "type": "text"}]',
        'token_hash', ${NOW_ISO}, ${NOW_ISO}),
      ('run-reports', 'Run reports',
        '[{"id": "run_id", "label": "Run", "type": "text"}, {"id": "content", "label": "Report", "type": "text", "isMarkdown": true}, {"id": "content_de", "label": "Report (German)", "type": "text", "isMarkdown": true}, {"id": "content_it", "label": "Report (Italian)", "type": "text", "isMarkdown": true}]',
        'run_id', ${NOW_ISO}, ${NOW_ISO}),
      ('api-keys', 'API keys',
        '[{"id": "key_name", "label": "Name", "type": "text"}, {"id": "provider", "label": "Provider", "type": "select", "options": ["anthropic", "openai", "opencode-go"]}, {"id": "api_key", "label": "Key", "type": "text", "isSecret": true}, {"id": "refusal", "label": "Refusal", "type": "text", "description": "Why a provider last refused this key. Runs skip the key until you clear this."}]',
        'key_name', ${NOW_ISO}, ${NOW_ISO})`,

  `CREATE TABLE collection_records (
    collection_id TEXT NOT NULL REFERENCES collections(id),
    key TEXT NOT NULL,
    field_values JSONB NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (collection_id, key)
  )`,

  `CREATE TABLE collection_record_secrets (
    collection_id TEXT NOT NULL,
    key TEXT NOT NULL,
    field_id TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (collection_id, key, field_id),
    FOREIGN KEY (collection_id, key) REFERENCES collection_records (collection_id, key)
      ON UPDATE CASCADE ON DELETE CASCADE
  )`,

  `CREATE TABLE collection_record_counts (
    collection_id TEXT PRIMARY KEY NOT NULL,
    count INTEGER NOT NULL
  )`,

  `CREATE TABLE collection_record_search (
    collection_id TEXT NOT NULL,
    key TEXT NOT NULL,
    field_values JSONB NOT NULL,
    PRIMARY KEY (collection_id, key),
    FOREIGN KEY (collection_id, key) REFERENCES collection_records (collection_id, key)
      ON UPDATE CASCADE ON DELETE CASCADE
  )`,

  `CREATE TABLE collection_record_search_state (
    collection_id TEXT PRIMARY KEY NOT NULL,
    after_key TEXT NOT NULL DEFAULT ''
  )`,

  `CREATE TABLE collection_record_text (
    collection_id TEXT NOT NULL,
    key TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (collection_id, key)
  )`,
  `CREATE INDEX collection_record_text_trgm
    ON collection_record_text USING gin (body public.gin_trgm_ops)`,

  `CREATE TABLE collection_record_text_state (
    collection_id TEXT PRIMARY KEY NOT NULL,
    after_key TEXT NOT NULL DEFAULT '',
    is_complete SMALLINT NOT NULL DEFAULT 0 CHECK (is_complete IN (0, 1))
  )`,

  `CREATE TABLE collection_value_index (
    collection_id TEXT NOT NULL,
    field_id TEXT NOT NULL,
    after_key TEXT NOT NULL DEFAULT '',
    is_complete SMALLINT NOT NULL DEFAULT 0 CHECK (is_complete IN (0, 1)),
    is_removed SMALLINT NOT NULL DEFAULT 0 CHECK (is_removed IN (0, 1)),
    PRIMARY KEY (collection_id, field_id)
  )`,

  `CREATE TABLE collection_record_values (
    collection_id TEXT NOT NULL,
    field_id TEXT NOT NULL,
    value JSONB NOT NULL,
    key TEXT NOT NULL,
    PRIMARY KEY (collection_id, field_id, value, key)
  )`,
  `CREATE INDEX collection_record_values_by_key
    ON collection_record_values (collection_id, key, field_id, value)`,

  `CREATE TABLE collection_value_counts (
    collection_id TEXT NOT NULL,
    field_id TEXT NOT NULL,
    value JSONB NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (collection_id, field_id, value)
  )`,

  // Attachments
  `CREATE TABLE attachments (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    uploader_id TEXT NOT NULL,
    step_id TEXT,
    collection_id TEXT REFERENCES collections(id),
    field_key TEXT,
    blob_key TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX attachments_step ON attachments(step_id, created_at) WHERE step_id IS NOT NULL`,

  // Chats
  `CREATE TABLE chats (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    title TEXT,
    status TEXT CHECK (status IN ('running', 'failed', 'interrupted')),
    reports JSONB,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,

  `CREATE TABLE chat_origins (
    chat_id TEXT PRIMARY KEY NOT NULL REFERENCES chats(id),
    owner_user_id TEXT,
    project_id TEXT,
    step_id TEXT,
    trigger JSONB,
    result TEXT,
    CHECK ((owner_user_id IS NOT NULL AND trigger IS NULL)
      OR (owner_user_id IS NULL AND project_id IS NULL AND trigger IS NOT NULL))
  )`,
  `CREATE INDEX origins_owner ON chat_origins(owner_user_id) WHERE owner_user_id IS NOT NULL`,
  `CREATE INDEX origins_owner_step ON chat_origins(owner_user_id, step_id) WHERE step_id IS NOT NULL`,
  `CREATE INDEX origins_step ON chat_origins((trigger ->> 'ticketId'), (trigger ->> 'stepId'))
    WHERE trigger IS NOT NULL`,
  `CREATE INDEX origins_automation ON chat_origins((trigger ->> 'type'), (trigger ->> 'automationId'))
    WHERE trigger IS NOT NULL`,
  `CREATE INDEX origins_reference ON chat_origins((trigger ->> 'reference'))
    WHERE (trigger ->> 'reference') IS NOT NULL`,

  `CREATE TABLE chat_attachments (
    chat_id TEXT NOT NULL REFERENCES chats(id),
    attachment_id TEXT NOT NULL REFERENCES attachments(id),
    PRIMARY KEY (chat_id, attachment_id)
  )`,
  `CREATE INDEX chat_attachments_attachment ON chat_attachments(attachment_id)`,

  `CREATE TABLE chat_inputs (
    chat_id TEXT NOT NULL REFERENCES chats(id),
    input_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (chat_id, input_id),
    UNIQUE (chat_id, ordinal)
  )`,

  `CREATE TABLE chat_sessions (
    seq BIGSERIAL NOT NULL,
    chat_id TEXT NOT NULL REFERENCES chats(id),
    session_id TEXT NOT NULL,
    parent_session_id TEXT,
    info_json TEXT NOT NULL,
    PRIMARY KEY (chat_id, session_id)
  )`,

  `CREATE TABLE chat_messages (
    seq BIGSERIAL NOT NULL,
    chat_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    json TEXT NOT NULL,
    is_live SMALLINT NOT NULL DEFAULT 0 CHECK (is_live IN (0, 1)),
    committed SMALLINT NOT NULL DEFAULT 0,
    PRIMARY KEY (chat_id, session_id, message_id),
    UNIQUE (chat_id, session_id, ordinal)
  )`,

  // Workflows, projects, tickets, comments, notifications
  `CREATE TABLE workflows (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    creator_user_id TEXT NOT NULL,
    editor_user_ids TEXT NOT NULL,
    is_archived SMALLINT NOT NULL
  )`,

  `CREATE TABLE workflow_versions (
    id TEXT PRIMARY KEY NOT NULL,
    workflow_id TEXT NOT NULL REFERENCES workflows(id),
    number INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    is_frozen SMALLINT NOT NULL CHECK (is_frozen IN (0, 1)),
    steps TEXT NOT NULL,
    UNIQUE (workflow_id, number)
  )`,

  `CREATE TABLE workflow_attachments (
    attachment_id TEXT PRIMARY KEY NOT NULL REFERENCES attachments(id),
    workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE
  )`,

  `CREATE TABLE projects (
    id TEXT PRIMARY KEY NOT NULL,
    workflow_id TEXT NOT NULL REFERENCES workflows(id),
    workflow_version_id TEXT REFERENCES workflow_versions(id),
    name TEXT NOT NULL,
    admin_user_ids TEXT NOT NULL,
    default_assignees TEXT NOT NULL,
    slug TEXT UNIQUE,
    is_archived SMALLINT NOT NULL,
    step_history_access TEXT NOT NULL DEFAULT '[]',
    automation_triggers TEXT NOT NULL DEFAULT '[]'
  )`,
  `CREATE INDEX projects_workflow ON projects(workflow_id)`,

  `CREATE TABLE step_members (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    step_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (project_id, step_id, user_id)
  )`,
  `CREATE INDEX step_members_user ON step_members(user_id)`,

  `CREATE TABLE tickets (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    workflow_version_id TEXT NOT NULL REFERENCES workflow_versions(id),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL,
    creator_user_id TEXT,
    steps TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX tickets_project ON tickets(project_id, created_at)`,

  `CREATE TABLE completed_steps (
    step_id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    snapshot TEXT NOT NULL
  )`,

  `CREATE TABLE completed_step_files (
    step_id TEXT NOT NULL REFERENCES completed_steps(step_id) ON DELETE CASCADE,
    attachment_id TEXT NOT NULL REFERENCES attachments(id),
    PRIMARY KEY (attachment_id, step_id)
  )`,

  `CREATE TABLE step_result_versions (
    id SERIAL PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    step_definition_id TEXT NOT NULL,
    result_key TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    snapshot TEXT NOT NULL
  )`,
  `CREATE INDEX step_result_versions_key
    ON step_result_versions(ticket_id, step_definition_id, result_key, id DESC)`,

  `CREATE TABLE step_result_inputs (
    collection_id TEXT NOT NULL,
    record_key TEXT NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    step_definition_id TEXT NOT NULL,
    PRIMARY KEY (collection_id, record_key, ticket_id, step_definition_id)
  )`,
  `CREATE INDEX step_result_inputs_ticket
    ON step_result_inputs(ticket_id, step_definition_id)`,

  `CREATE TABLE workflow_comments (
    seq BIGSERIAL NOT NULL,
    id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    step_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    body TEXT NOT NULL,
    translations TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX workflow_comments_step ON workflow_comments(step_id, created_at)`,

  `CREATE TABLE workflow_notifications (
    seq BIGSERIAL NOT NULL,
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('to_do', 'automation_ended', 'names_deactivated')),
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    step_id TEXT,
    read_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX workflow_notifications_user
    ON workflow_notifications(user_id, read_at, created_at)`,

  `CREATE TABLE command_log (
    id BIGSERIAL PRIMARY KEY,
    command TEXT NOT NULL,
    user_id TEXT,
    agent_id TEXT,
    chat_id TEXT,
    workflow_id TEXT,
    project_id TEXT,
    ticket_id TEXT,
    step_id TEXT,
    details TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX command_log_step ON command_log(ticket_id, step_id) WHERE step_id IS NOT NULL`,

  // Benchmarks
  `CREATE TABLE benchmark_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    definition TEXT NOT NULL,
    grader TEXT
  )`,

  `CREATE TABLE benchmark_runs (
    id TEXT PRIMARY KEY NOT NULL,
    started_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'interrupted')),
    comparison TEXT NOT NULL,
    grader_candidates TEXT
  )`,

  `CREATE TABLE benchmark_attempts (
    seq BIGSERIAL NOT NULL,
    run_id TEXT NOT NULL REFERENCES benchmark_runs(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL,
    case_id TEXT NOT NULL,
    result TEXT NOT NULL,
    candidate_transcript TEXT NOT NULL,
    grader_transcript TEXT,
    PRIMARY KEY (run_id, agent_id, model, case_id)
  )`,

  // Collection indexing views, helper functions, and triggers
  `CREATE VIEW collection_filter_fields AS
    SELECT c.id AS collection_id, choice ->> 'field' AS field_id
    FROM collections c
    CROSS JOIN LATERAL jsonb_array_elements(
      COALESCE(c.layout -> 'search' -> 'filters', '[]'::jsonb)
    ) AS choice`,

  `CREATE VIEW collection_search_fields AS
    SELECT c.id AS collection_id, field AS field_id
    FROM collections c
    CROSS JOIN LATERAL jsonb_array_elements_text(
      COALESCE(c.layout -> 'search' -> 'fields', '[]'::jsonb)
    ) AS field
    UNION
    SELECT c.id, choice ->> 'field'
    FROM collections c
    CROSS JOIN LATERAL jsonb_array_elements(
      COALESCE(c.layout -> 'search' -> 'filters', '[]'::jsonb)
    ) AS choice
    UNION
    SELECT c.id, choice ->> 'iconLink'
    FROM collections c
    CROSS JOIN LATERAL jsonb_array_elements(
      COALESCE(c.layout -> 'search' -> 'filters', '[]'::jsonb)
    ) AS choice
    WHERE choice ->> 'iconLink' IS NOT NULL`,

  `CREATE VIEW collection_search_projection AS
    SELECT r.collection_id, r.key, COALESCE((
      SELECT jsonb_object_agg(f.field_id, r.field_values -> f.field_id)
      FROM collection_search_fields f
      WHERE f.collection_id = r.collection_id AND r.field_values ? f.field_id
    ), '{}'::jsonb) AS field_values
    FROM collection_records r
    WHERE EXISTS (SELECT 1 FROM collection_search_fields f WHERE f.collection_id = r.collection_id)`,

  `CREATE FUNCTION collection_field_items(val JSONB) RETURNS SETOF JSONB
    LANGUAGE sql IMMUTABLE STRICT AS $$
      SELECT elem FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(val) = 'array' THEN val ELSE '[]'::jsonb END
      ) AS elem
      UNION ALL
      SELECT obj.value FROM jsonb_each(
        CASE WHEN jsonb_typeof(val) = 'object' THEN val ELSE '{}'::jsonb END
      ) AS obj
      UNION ALL
      SELECT val WHERE jsonb_typeof(val) NOT IN ('array', 'object', 'null')
    $$`,

  `CREATE FUNCTION collection_record_text_body(p_collection_id TEXT, p_field_values JSONB) RETURNS TEXT
    LANGUAGE sql STABLE AS $$
      SELECT string_agg(item #>> '{}', ' ')
      FROM collection_search_fields field
      CROSS JOIN LATERAL collection_field_items(p_field_values -> field.field_id) AS item
      WHERE field.collection_id = p_collection_id
        AND jsonb_typeof(item) IN ('string', 'number')
    $$`,

  `CREATE FUNCTION collection_record_counted_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO collection_record_counts (collection_id, count) VALUES (NEW.collection_id, 1)
      ON CONFLICT (collection_id) DO UPDATE SET count = collection_record_counts.count + 1;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_counted AFTER INSERT ON collection_records
    FOR EACH ROW EXECUTE FUNCTION collection_record_counted_fn()`,

  `CREATE FUNCTION collection_record_uncounted_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE collection_record_counts SET count = count - 1
      WHERE collection_id = OLD.collection_id;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_uncounted AFTER DELETE ON collection_records
    FOR EACH ROW EXECUTE FUNCTION collection_record_uncounted_fn()`,

  `CREATE FUNCTION collection_record_search_upsert_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO collection_record_search (collection_id, key, field_values)
      SELECT collection_id, key, field_values FROM collection_search_projection
      WHERE collection_id = NEW.collection_id AND key = NEW.key
      ON CONFLICT (collection_id, key) DO UPDATE SET field_values = EXCLUDED.field_values;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_search_insert AFTER INSERT ON collection_records
    FOR EACH ROW EXECUTE FUNCTION collection_record_search_upsert_fn()`,
  `CREATE TRIGGER collection_record_search_update AFTER UPDATE OF field_values ON collection_records
    FOR EACH ROW WHEN (NEW.field_values IS DISTINCT FROM OLD.field_values)
    EXECUTE FUNCTION collection_record_search_upsert_fn()`,

  `CREATE FUNCTION collection_record_search_layout_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO collection_record_search_state (collection_id) VALUES (NEW.id)
      ON CONFLICT (collection_id) DO UPDATE SET after_key = '';
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_search_layout AFTER UPDATE OF layout ON collections
    FOR EACH ROW WHEN ((OLD.layout -> 'search') IS DISTINCT FROM (NEW.layout -> 'search'))
    EXECUTE FUNCTION collection_record_search_layout_fn()`,

  `CREATE FUNCTION collection_record_text_insert_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    DECLARE v_body TEXT;
    BEGIN
      v_body := collection_record_text_body(NEW.collection_id, NEW.field_values);
      IF v_body IS NOT NULL THEN
        INSERT INTO collection_record_text (collection_id, key, body)
        VALUES (NEW.collection_id, NEW.key, v_body)
        ON CONFLICT (collection_id, key) DO UPDATE SET body = EXCLUDED.body;
      END IF;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_text_insert AFTER INSERT ON collection_records
    FOR EACH ROW EXECUTE FUNCTION collection_record_text_insert_fn()`,

  `CREATE FUNCTION collection_record_text_update_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    DECLARE v_body TEXT;
    BEGIN
      v_body := collection_record_text_body(NEW.collection_id, NEW.field_values);
      IF OLD.key IS DISTINCT FROM NEW.key OR v_body IS NULL THEN
        DELETE FROM collection_record_text
        WHERE collection_id = OLD.collection_id AND key = OLD.key;
      END IF;
      IF v_body IS NOT NULL THEN
        INSERT INTO collection_record_text (collection_id, key, body)
        VALUES (NEW.collection_id, NEW.key, v_body)
        ON CONFLICT (collection_id, key) DO UPDATE SET body = EXCLUDED.body
          WHERE collection_record_text.body IS DISTINCT FROM EXCLUDED.body;
      END IF;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_text_update AFTER UPDATE ON collection_records
    FOR EACH ROW EXECUTE FUNCTION collection_record_text_update_fn()`,

  `CREATE FUNCTION collection_record_text_delete_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM collection_record_text WHERE collection_id = OLD.collection_id AND key = OLD.key;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_text_delete AFTER DELETE ON collection_records
    FOR EACH ROW EXECUTE FUNCTION collection_record_text_delete_fn()`,

  `CREATE FUNCTION collection_record_text_layout_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO collection_record_text_state (collection_id) VALUES (NEW.id)
      ON CONFLICT (collection_id) DO UPDATE SET after_key = '', is_complete = 0;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_text_layout AFTER UPDATE OF layout ON collections
    FOR EACH ROW WHEN ((OLD.layout -> 'search') IS DISTINCT FROM (NEW.layout -> 'search'))
    EXECUTE FUNCTION collection_record_text_layout_fn()`,

  `CREATE FUNCTION collection_value_counted_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO collection_value_counts (collection_id, field_id, value, count)
      VALUES (NEW.collection_id, NEW.field_id, NEW.value, 1)
      ON CONFLICT (collection_id, field_id, value)
        DO UPDATE SET count = collection_value_counts.count + 1;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_value_counted AFTER INSERT ON collection_record_values
    FOR EACH ROW EXECUTE FUNCTION collection_value_counted_fn()`,

  `CREATE FUNCTION collection_value_uncounted_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE collection_value_counts SET count = count - 1
      WHERE collection_id = OLD.collection_id AND field_id = OLD.field_id AND value = OLD.value;
      DELETE FROM collection_value_counts
      WHERE collection_id = OLD.collection_id AND field_id = OLD.field_id AND value = OLD.value
        AND count = 0;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_value_uncounted AFTER DELETE ON collection_record_values
    FOR EACH ROW EXECUTE FUNCTION collection_value_uncounted_fn()`,

  `CREATE FUNCTION collection_record_values_insert_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO collection_record_values (collection_id, field_id, value, key)
      SELECT NEW.collection_id, field.field_id, item, NEW.key
      FROM collection_value_index field
      CROSS JOIN LATERAL collection_field_items(NEW.field_values -> field.field_id) AS item
      WHERE field.collection_id = NEW.collection_id AND field.is_removed = 0
        AND jsonb_typeof(item) IN ('string', 'number', 'boolean')
      ON CONFLICT DO NOTHING;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_values_insert AFTER INSERT ON collection_records
    FOR EACH ROW EXECUTE FUNCTION collection_record_values_insert_fn()`,

  `CREATE FUNCTION collection_record_values_update_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM collection_record_values
      WHERE collection_id = OLD.collection_id AND key = OLD.key;
      INSERT INTO collection_record_values (collection_id, field_id, value, key)
      SELECT NEW.collection_id, field.field_id, item, NEW.key
      FROM collection_value_index field
      CROSS JOIN LATERAL collection_field_items(NEW.field_values -> field.field_id) AS item
      WHERE field.collection_id = NEW.collection_id AND field.is_removed = 0
        AND jsonb_typeof(item) IN ('string', 'number', 'boolean')
      ON CONFLICT DO NOTHING;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_values_update AFTER UPDATE ON collection_records
    FOR EACH ROW WHEN (NEW.field_values IS DISTINCT FROM OLD.field_values OR NEW.key IS DISTINCT FROM OLD.key)
    EXECUTE FUNCTION collection_record_values_update_fn()`,

  `CREATE FUNCTION collection_record_values_delete_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM collection_record_values
      WHERE collection_id = OLD.collection_id AND key = OLD.key;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_record_values_delete AFTER DELETE ON collection_records
    FOR EACH ROW EXECUTE FUNCTION collection_record_values_delete_fn()`,

  `CREATE FUNCTION collection_value_index_created_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO collection_value_index (collection_id, field_id)
      SELECT DISTINCT collection_id, field_id FROM collection_filter_fields
      WHERE collection_id = NEW.id
      ON CONFLICT DO NOTHING;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_value_index_created AFTER INSERT ON collections
    FOR EACH ROW EXECUTE FUNCTION collection_value_index_created_fn()`,

  `CREATE FUNCTION collection_value_index_filters_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE collection_value_index SET is_removed = 1
      WHERE collection_id = NEW.id AND field_id NOT IN (
        SELECT field_id FROM collection_filter_fields WHERE collection_id = NEW.id
      );
      INSERT INTO collection_value_index (collection_id, field_id)
      SELECT DISTINCT collection_id, field_id FROM collection_filter_fields
      WHERE collection_id = NEW.id
      ON CONFLICT (collection_id, field_id) DO UPDATE
        SET after_key = '', is_complete = 0, is_removed = 0
        WHERE collection_value_index.is_removed = 1;
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER collection_value_index_filters AFTER UPDATE OF layout ON collections
    FOR EACH ROW WHEN ((OLD.layout -> 'search' -> 'filters') IS DISTINCT FROM (NEW.layout -> 'search' -> 'filters'))
    EXECUTE FUNCTION collection_value_index_filters_fn()`,
];

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of STATEMENTS) {
    yield* sql.unsafe(statement);
  }
});
