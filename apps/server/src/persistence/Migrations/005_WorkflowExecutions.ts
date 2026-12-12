import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface View {
  readonly id: string;
  readonly subSteps: ReadonlyArray<View>;
}
interface Visit {
  readonly stepDefinitionId: string;
  readonly status: { readonly type: string };
}

/** Before charts, a ticket visited each view at most once and opened every child in parallel. */
const position = (views: ReadonlyArray<View>, visits: ReadonlyArray<Visit>, status: string) => {
  const keys = new Map<string, string>();
  const index = (view: View) => {
    keys.set(view.id, "v" + keys.size);
    view.subSteps.forEach(index);
  };
  views.forEach(index);
  const statuses = new Map(visits.map((v) => [v.stepDefinitionId, v.status.type]));
  const region = (view: View): unknown => {
    const current = statuses.get(view.id);
    if (!current || current === "completed") return "done";
    const parts = Object.fromEntries(view.subSteps.map((child, i) => ["r" + i, region(child)]));
    return {
      [keys.get(view.id)!]: {
        active: { self: current, ...(view.subSteps.length ? { parts } : {}) },
      },
    };
  };
  const active = views.find(
    (view) => statuses.has(view.id) && statuses.get(view.id) !== "completed",
  );
  return JSON.stringify({
    value: status === "open" && active ? { open: region(active) } : status,
    status: status === "open" ? "active" : "done",
    context: {},
    historyValue: {},
    children: {},
  });
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workflow_versions ADD COLUMN chart TEXT`;
  yield* sql`ALTER TABLE tickets ADD COLUMN execution TEXT`;
  // Read only the old positions. Large field values and attachments stay in Postgres.
  const versions = yield* sql<{
    id: string;
    steps: ReadonlyArray<View>;
  }>`SELECT id, steps::jsonb AS steps FROM workflow_versions`;
  for (const version of versions) {
    const tickets = yield* sql<{ id: string; status: string; visits: ReadonlyArray<Visit> }>`
      SELECT id, status::jsonb->>'type' AS status,
        (SELECT jsonb_agg(jsonb_build_object('stepDefinitionId',s->'stepDefinitionId','status',s->'status'))
          FROM jsonb_array_elements(steps::jsonb) AS s) AS visits
      FROM tickets WHERE workflow_version_id = ${version.id}`;
    for (const ticket of tickets) {
      const execution = position(version.steps, ticket.visits ?? [], ticket.status);
      yield* sql`UPDATE tickets SET execution = ${execution} WHERE id = ${ticket.id}`;
    }
  }
  yield* sql`ALTER TABLE tickets ALTER COLUMN execution SET NOT NULL`;
  yield* sql`CREATE TABLE pending_calculations (
    ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
    revision BIGINT NOT NULL DEFAULT 1
  )`;
});
