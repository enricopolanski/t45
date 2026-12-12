import { Refused, Project, StepHistoryAccess } from "@t45/contracts/models/Workflow";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import { inJsonList } from "../persistence/JsonList.ts";
import * as ReadCache from "../persistence/ReadCache.ts";
import { SUPPORT_BOARD } from "./SupportBoard.ts";

const Row = Schema.Struct({
  ...Project.fields,
  adminUserIds: Schema.fromJsonString(Project.fields.adminUserIds),
  defaultAssignees: Schema.fromJsonString(Project.fields.defaultAssignees),
  stepHistoryAccess: Schema.optionalKey(Schema.fromJsonString(Schema.Array(StepHistoryAccess))),
  isArchived: Schema.BooleanFromBit,
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const encodeRow = Schema.encodeEffect(Row);

const COLUMNS = `id, workflow_id AS "workflowId", workflow_version_id AS "workflowVersionId", name,
  admin_user_ids AS "adminUserIds", default_assignees AS "defaultAssignees", slug,
  is_archived AS "isArchived", step_history_access AS "stepHistoryAccess"`;

/** A member of one of the workflow's steps in a project; `stepId` is the step's definition id. */
interface StepMember {
  readonly projectId: string;
  readonly stepId: string;
  readonly userId: string;
}
const MEMBER_COLUMNS = `project_id AS "projectId", step_id AS "stepId", user_id AS "userId"`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const byId = ReadCache.make<string, Project | null>(sql);
  const memberSteps = ReadCache.make<
    string,
    ReadonlyArray<Pick<StepMember, "projectId" | "stepId">>
  >(sql);
  const read = (where: Fragment) =>
    sql`SELECT ${sql.literal(COLUMNS)} FROM projects WHERE ${where}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.orDie,
    );
  const first = Effect.map(([project]: ReadonlyArray<Project>) => project ?? null);

  return {
    list: read(sql`1 = 1 ORDER BY LOWER(name), id`),
    get: (id: string) => byId.get(id, read(sql`id = ${id}`).pipe(first)),
    forTicketStart: (id: string) => read(sql`id = ${id} FOR SHARE`).pipe(first),
    getByIdOrSlug: (idOrSlug: string, lock = false) =>
      read(
        sql`id = ${idOrSlug} OR slug = ${idOrSlug} ORDER BY (id = ${idOrSlug}) DESC LIMIT 1 ${lock ? sql`FOR NO KEY UPDATE` : sql``}`,
      ).pipe(first),
    listForWorkflow: (workflowId: string) =>
      read(sql`workflow_id = ${workflowId} ORDER BY LOWER(name), id`),
    insert: (project: Project) =>
      Effect.gen(function* () {
        const row = yield* encodeRow(project);
        yield* sql`INSERT INTO projects (id, workflow_id, workflow_version_id, name,
              admin_user_ids, default_assignees, slug, is_archived, step_history_access)
            VALUES (${row.id}, ${row.workflowId}, ${row.workflowVersionId}, ${row.name},
              ${row.adminUserIds}, ${row.defaultAssignees}, ${row.slug}, ${row.isArchived},
              ${row.stepHistoryAccess ?? "[]"})`;
      }).pipe(byId.writing, Effect.orDie),
    update: (project: Project) =>
      Effect.gen(function* () {
        if (project.slug !== null) {
          const taken = yield* sql`SELECT id FROM projects
              WHERE (slug = ${project.slug} OR id = ${project.slug}) AND id <> ${project.id}
              LIMIT 1`.pipe(Effect.orDie);
          if (taken.length > 0) return yield* new Refused({ reason: "slug_taken" });
        }
        const row = yield* encodeRow(project).pipe(Effect.orDie);
        yield* sql`UPDATE projects SET name = ${row.name},
              workflow_version_id = ${row.workflowVersionId},
              admin_user_ids = ${row.adminUserIds},
              default_assignees = ${row.defaultAssignees}, slug = ${row.slug},
              is_archived = ${row.isArchived}, step_history_access = ${row.stepHistoryAccess ?? "[]"}
            WHERE id = ${row.id}`.pipe(Effect.orDie);
      }).pipe(byId.writing),
    members: {
      listForProject: (projectId: string) =>
        sql<StepMember>`SELECT ${sql.literal(MEMBER_COLUMNS)} FROM step_members
            WHERE project_id = ${projectId} ORDER BY step_id, user_id`.pipe(Effect.orDie),
      /** Active users and agents assigned to `stepId` in `projectId`, filtered in one query. */
      activeStepUserIds: (projectId: string, stepId: string) =>
        sql<{ readonly userId: string }>`SELECT sm.user_id AS "userId"
            FROM step_members sm
            WHERE sm.project_id = ${projectId} AND sm.step_id = ${stepId}
              AND (
                EXISTS (SELECT 1 FROM users u WHERE u.id = sm.user_id AND u.state = 'active')
                OR EXISTS (SELECT 1 FROM agents a WHERE a.id = sm.user_id AND a.status = 'active')
              )
            ORDER BY sm.user_id`.pipe(
          Effect.map((rows) => rows.map((row) => row.userId)),
          Effect.orDie,
        ),
      /** A delegation grants only steps shared by every participant. The primary key
       * makes each participant count once. Everyone has the support step. */
      shared: (ids: ReadonlyArray<string>, projectId?: string) =>
        memberSteps.get(
          JSON.stringify([projectId, ids]),
          sql<
            Pick<StepMember, "projectId" | "stepId">
          >`SELECT project_id AS "projectId", step_id AS "stepId" FROM step_members
              WHERE ${inJsonList(sql, "user_id", ids)} AND project_id <> ${SUPPORT_BOARD.projectId}
              ${projectId === undefined ? sql`` : sql`AND project_id = ${projectId}`}
              GROUP BY project_id, step_id HAVING COUNT(*) = ${ids.length}`.pipe(
            Effect.map((rows) =>
              ids.length && (projectId === undefined || projectId === SUPPORT_BOARD.projectId)
                ? [...rows, { projectId: SUPPORT_BOARD.projectId, stepId: SUPPORT_BOARD.stepId }]
                : rows,
            ),
            Effect.orDie,
          ),
        ),
      /** Adding someone who already is a member changes nothing. */
      add: (member: StepMember) =>
        sql`INSERT INTO step_members (project_id, step_id, user_id)
            VALUES (${member.projectId}, ${member.stepId}, ${member.userId})
            ON CONFLICT DO NOTHING`.pipe(Effect.asVoid, memberSteps.writing, Effect.orDie),
      remove: (member: StepMember) =>
        sql`DELETE FROM step_members WHERE project_id = ${member.projectId}
            AND step_id = ${member.stepId} AND user_id = ${member.userId}`.pipe(
          Effect.asVoid,
          memberSteps.writing,
          Effect.orDie,
        ),
    },
  };
});

export class ProjectRepository extends Context.Service<
  ProjectRepository,
  Effect.Success<typeof make>
>()("t45/workflows/ProjectRepository") {}

export const layer = Layer.effect(ProjectRepository, make);
