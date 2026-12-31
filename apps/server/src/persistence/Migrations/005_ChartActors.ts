import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Running charts, every command they received, and the definitions edited in T45 they run on. The
 * prefix is `chart_`, because an actor is a user or an agent elsewhere. There is nothing to carry
 * over: a run in progress has no version that an actor could go on with.
 */
const statements = [
  `CREATE TABLE chart_definitions (
    version TEXT PRIMARY KEY NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  // The root is the actor that no other one started.
  `CREATE TABLE chart_actors (
    id TEXT PRIMARY KEY NOT NULL,
    root_id TEXT NOT NULL REFERENCES chart_actors(id) ON DELETE CASCADE,
    chart TEXT NOT NULL,
    version TEXT NOT NULL,
    definition_version TEXT REFERENCES chart_definitions(version),
    state TEXT NOT NULL,
    runs TEXT NOT NULL,
    timers TEXT NOT NULL,
    next_timer_at TEXT,
    seq INTEGER NOT NULL,
    commits INTEGER NOT NULL,
    is_at_end BOOLEAN NOT NULL,
    stop TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX chart_actors_root ON chart_actors(root_id)`,
  `CREATE INDEX chart_actors_next_timer ON chart_actors(next_timer_at)
    WHERE next_timer_at IS NOT NULL AND stop IS NULL`,
  `CREATE INDEX chart_actors_running ON chart_actors(id) WHERE runs <> '[]' AND stop IS NULL`,
  `CREATE INDEX chart_actors_open ON chart_actors(chart, created_at)
    WHERE NOT is_at_end AND stop IS NULL`,
  `CREATE TABLE chart_commands (
    actor_id TEXT NOT NULL REFERENCES chart_actors(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    command_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    version TEXT NOT NULL,
    name TEXT NOT NULL,
    payload TEXT NOT NULL,
    refusal TEXT,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (actor_id, seq),
    UNIQUE (actor_id, command_id)
  )`,
  `ALTER TABLE chats ADD COLUMN automation_run_id TEXT REFERENCES chart_actors(id)`,
] as const;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
});
