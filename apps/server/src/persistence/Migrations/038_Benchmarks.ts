import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE benchmark_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    definition TEXT NOT NULL,
    grader TEXT
  )`;
  yield* sql`CREATE TABLE benchmark_runs (
    id TEXT PRIMARY KEY NOT NULL,
    started_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'interrupted')),
    comparison TEXT NOT NULL,
    grader_candidates TEXT
  )`;
  yield* sql`CREATE TABLE benchmark_attempts (
    run_id TEXT NOT NULL REFERENCES benchmark_runs(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL,
    case_id TEXT NOT NULL,
    result TEXT NOT NULL,
    candidate_transcript TEXT NOT NULL,
    grader_transcript TEXT,
    PRIMARY KEY (run_id, agent_id, model, case_id)
  )`;
});
