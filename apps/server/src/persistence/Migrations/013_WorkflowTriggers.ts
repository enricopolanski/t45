import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface View {
  id: string;
  subSteps: View[];
  automationIds?: string[];
}
interface Trigger {
  stepId: string;
  automationId: string;
  trigger: string;
}

/** Preserve the old ordered workflow as data, including each project's automatic runs. */
const definition = (views: View[], rules: Trigger[]) => {
  const states: unknown[] = [];
  let automatic = false;
  const visit = (view: View, next: string | null) => {
    const automations = (view.automationIds ?? []).flatMap((automationId) => {
      const trigger = rules.find(
        (rule) => rule.stepId === view.id && rule.automationId === automationId,
      )?.trigger;
      return trigger && trigger !== "on_demand" ? [{ automationId, trigger }] : [];
    });
    if (automations.length) automatic = true;
    states.push({
      viewId: view.id,
      transitions: [{ on: "complete", target: next }],
      ...(automations.length ? { automations } : {}),
    });
    for (const child of view.subSteps) visit(child, null);
  };
  views.forEach((view, index) => visit(view, views[index + 1]?.id ?? null));
  return automatic ? JSON.stringify({ initial: views[0]!.id, states }) : null;
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const groups = yield* sql<{ workflow: string }>`SELECT DISTINCT workflow_id AS workflow
      FROM projects WHERE jsonb_array_length(automation_triggers::jsonb) > 0`;
  for (const { workflow } of groups) {
    const projects = yield* sql<{
      id: string;
      rules: Trigger[];
    }>`SELECT id,automation_triggers::jsonb AS rules
      FROM projects WHERE workflow_id=${workflow}`;
    const versions = yield* sql<{
      id: string;
      number: number;
      steps: View[];
      chart: string | null;
    }>`SELECT id,number,steps::jsonb AS steps,chart
      FROM workflow_versions WHERE workflow_id=${workflow} ORDER BY number`;
    const latest = versions.at(-1);
    if (!latest) continue;
    for (const version of versions) {
      if (version.chart !== null) continue;
      const variants = new Map<string | null, string[]>();
      for (const project of projects) {
        const chart = definition(version.steps, project.rules);
        const ids = variants.get(chart) ?? [];
        ids.push(project.id);
        variants.set(chart, ids);
      }
      if (variants.size === 1) {
        yield* sql`UPDATE workflow_versions SET chart=${definition(version.steps, projects[0]!.rules)} WHERE id=${version.id}`;
        continue;
      }
      // A shared definition can no longer vary by project. Pin conflicting live uses to
      // frozen variants, keeping the original latest id as the workflow's editable head.
      for (const [chart, ids] of variants) {
        if (chart === null) continue;
        const uses =
          yield* sql`SELECT 1 FROM projects WHERE workflow_version_id=${version.id} AND id IN ${sql.in(ids)}
          UNION SELECT 1 FROM tickets WHERE workflow_version_id=${version.id} AND project_id IN ${sql.in(ids)} LIMIT 1`;
        if (!uses.length) continue;
        const [head] = yield* sql<{
          number: number;
        }>`UPDATE workflow_versions SET number=number+1 WHERE id=${latest.id} RETURNING number`;
        const [copy] = yield* sql<{
          id: string;
        }>`INSERT INTO workflow_versions (id,workflow_id,number,revision,is_frozen,steps,chart)
          SELECT gen_random_uuid()::text,workflow_id,${head!.number - 1},revision,1,steps,${chart}
          FROM workflow_versions WHERE id=${version.id} RETURNING id`;
        yield* sql`UPDATE projects SET workflow_version_id=${copy!.id} WHERE workflow_version_id=${version.id} AND id IN ${sql.in(ids)}`;
        yield* sql`UPDATE tickets SET workflow_version_id=${copy!.id} WHERE workflow_version_id=${version.id} AND project_id IN ${sql.in(ids)}`;
      }
    }
  }
  yield* sql`ALTER TABLE projects DROP COLUMN automation_triggers`;
});
