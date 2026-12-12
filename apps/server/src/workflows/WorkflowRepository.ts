import { WorkflowChart } from "@t45/contracts/models/WorkflowDefinition";
import { Workflow, WorkflowVersion } from "@t45/contracts/models/Workflow";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import * as ReadCache from "../persistence/ReadCache.ts";

const Row = Schema.Struct({
  ...Workflow.fields,
  editorUserIds: Schema.fromJsonString(Workflow.fields.editorUserIds),
  isArchived: Schema.BooleanFromBit,
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const encodeRow = Schema.encodeEffect(Row);
const VersionRow = Schema.Struct({
  ...WorkflowVersion.fields,
  isFrozen: Schema.BooleanFromBit,
  steps: Schema.fromJsonString(WorkflowVersion.fields.steps),
  chart: Schema.NullOr(Schema.fromJsonString(WorkflowChart)),
});
const decodeVersions = Schema.decodeUnknownEffect(Schema.Array(VersionRow));
const encodeVersion = Schema.encodeEffect(VersionRow);

const COLUMNS = `id, name, creator_user_id AS "creatorUserId", editor_user_ids AS "editorUserIds",
  is_archived AS "isArchived"`;
const VERSION_COLUMNS = `id, workflow_id AS "workflowId", number, revision,
  is_frozen AS "isFrozen", steps, chart`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const frozenVersions = new Map<string, WorkflowVersion>();
  const byId = ReadCache.make<string, Workflow | null>(sql);
  const read = (where: Fragment) =>
    sql`SELECT ${sql.literal(COLUMNS)} FROM workflows WHERE ${where}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.orDie,
    );
  const readVersions = (where: Fragment) =>
    sql`SELECT ${sql.literal(VERSION_COLUMNS)} FROM workflow_versions WHERE ${where}`.pipe(
      Effect.flatMap(decodeVersions),
      Effect.map((rows) =>
        rows.map(({ chart, ...version }): WorkflowVersion =>
          chart === null ? version : { ...version, chart },
        ),
      ),
      Effect.orDie,
    );

  return {
    list: read(sql`1 = 1 ORDER BY LOWER(name), id`),
    get: (id: string) =>
      byId.get(id, read(sql`id = ${id}`).pipe(Effect.map(([workflow]) => workflow ?? null))),
    /** The workflows with a version in which a step runs the automation. */
    listAttaching: (automationId: string) =>
      read(
        sql`EXISTS (SELECT 1 FROM workflow_versions v
          WHERE v.workflow_id = workflows.id
            AND jsonb_path_exists(
              v.steps::jsonb,
              '$.**.automationIds[*] ? (@ == $id)',
              jsonb_build_object('id', ${automationId}::text)
            ))`,
      ),
    /** Inserts the workflow, or replaces the one with its id. */
    save: (workflow: Workflow) =>
      Effect.gen(function* () {
        const row = yield* encodeRow(workflow);
        yield* sql`INSERT INTO workflows (id, name, creator_user_id, editor_user_ids, is_archived)
            VALUES (${row.id}, ${row.name}, ${row.creatorUserId}, ${row.editorUserIds},
              ${row.isArchived})
            ON CONFLICT (id) DO UPDATE SET name = excluded.name,
              editor_user_ids = excluded.editor_user_ids, is_archived = excluded.is_archived`;
      }).pipe(byId.writing, Effect.orDie),
    versions: {
      get: (id: string) => {
        const cached = frozenVersions.get(id);
        if (cached !== undefined) return Effect.succeed(cached);
        return readVersions(sql`id = ${id}`).pipe(
          Effect.map(([version]) => {
            if (version?.isFrozen) frozenVersions.set(id, version);
            return version ?? null;
          }),
        );
      },
      /** Every version of the workflow, oldest first: never empty for a workflow that exists. */
      listForWorkflow: (workflowId: string) =>
        readVersions(sql`workflow_id = ${workflowId} ORDER BY number`).pipe(
          Effect.tap((versions) =>
            Effect.sync(() => {
              for (const version of versions) {
                if (version.isFrozen) frozenVersions.set(version.id, version);
              }
            }),
          ),
        ),
      /** Inserts the version, or replaces the steps, revision and frozen state of the one with its id. */
      save: (version: WorkflowVersion) =>
        Effect.gen(function* () {
          frozenVersions.delete(version.id);
          const row = yield* encodeVersion({ ...version, chart: version.chart ?? null });
          yield* sql`INSERT INTO workflow_versions (id, workflow_id, number, revision, is_frozen,
                steps, chart)
              VALUES (${row.id}, ${row.workflowId}, ${row.number}, ${row.revision},
                ${row.isFrozen}, ${row.steps}, ${row.chart})
              ON CONFLICT (id) DO UPDATE SET revision = excluded.revision,
                is_frozen = excluded.is_frozen, steps = excluded.steps, chart = excluded.chart`;
          yield* sql.afterCommit(
            Effect.sync(() => {
              frozenVersions.delete(version.id);
            }),
          );
        }).pipe(Effect.orDie),
    },
  };
});

export class WorkflowRepository extends Context.Service<
  WorkflowRepository,
  Effect.Success<typeof make>
>()("t45/workflows/WorkflowRepository") {}

export const layer = Layer.effect(WorkflowRepository, make);
