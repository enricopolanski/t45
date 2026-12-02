import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE benchmark_tasks
    SET definition = json_set(json_remove(definition, '$.automationId'), '$.agentId', (
      SELECT a.agent_id FROM automations a
      WHERE a.id = json_extract(benchmark_tasks.definition, '$.automationId')
    ))
    WHERE json_type(definition, '$.agentId') IS NULL
      AND EXISTS (
        SELECT 1 FROM automations a WHERE a.id = json_extract(benchmark_tasks.definition, '$.automationId')
      )`;
  yield* sql`UPDATE benchmark_tasks SET definition = json_remove(definition, '$.automationId')
    WHERE json_type(definition, '$.automationId') IS NOT NULL`;
});
