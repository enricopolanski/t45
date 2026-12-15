import { Refused, Project } from "@t45/contracts/models/Workflow";
import { StepAutomationTrigger, StepHistoryAccess } from "@t45/contracts/models/Workflow";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import * as ReadCache from "../persistence/ReadCache.ts";
import { SUPPORT_BOARD } from "./SupportBoard.ts";

const Row = Schema.Struct({
  ...Project.fields,
  adminUserIds: Schema.fromJsonString(Project.fields.adminUserIds),
  defaultAssignees: Schema.fromJsonString(Project.fields.defaultAssignees),
  stepHistoryAccess: Schema.optionalKey(Schema.fromJsonString(Schema.Array(StepHistoryAccess))),
  automationTriggers: Schema.optionalKey(
    Schema.fromJsonString(Schema.Array(StepAutomationTrigger)),
  ),
  isArchived: Schema.BooleanFromBit,
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const encodeRow = Schema.encodeEffect(Row);

const COLUMNS = `id, workflow_id AS "workflowId", workflow_version_id AS "workflowVersionId", name,
  admin_user_ids AS "adminUserIds", default_assignees AS "defaultAssignees", slug,
  is_archived AS "isArchived", step_history_access AS "stepHistoryAccess",
  automation_triggers AS "automationTriggers"`;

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
  const memberSteps = ReadCache.make<string, ReadonlyArray<string>>(sql);
  const read = (where: Fragment) =>
    sql`SELECT ${sql.literal(COLUMNS)} FROM projects WHERE ${where}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.orDie,
    );
  const first = Effect.map(([project]: ReadonlyArray<Project>) => project ?? null);

  return {
    list: read(sql`1 = 1 ORDER BY LOWER(name), id`),
    get: (id: string) => byId.get(id, read(sql`id = ${id}`).pipe(first)),
    getByIdOrSlug: (idOrSlug: string) =>
      read(
        sql`id = ${idOrSlug} OR slug = ${idOrSlug} ORDER BY (id = ${idOrSlug}) DESC LIMIT 1`,
      ).pipe(first),
    listForWorkflow: (workflowId: string) =>
      read(sql`workflow_id = ${workflowId} ORDER BY LOWER(name), id`),
    insert: (project: Project) =>
      Effect.gen(function* () {
        const row = yield* encodeRow(project);
        yield* sql`INSERT INTO projects (id, workflow_id, workflow_version_id, name,
              admin_user_ids, default_assignees, slug, is_archived, step_history_access,
              automation_triggers)
            VALUES (${row.id}, ${row.workflowId}, ${row.workflowVersionId}, ${row.name},
              ${row.adminUserIds}, ${row.defaultAssignees}, ${row.slug}, ${row.isArchived},
              ${row.stepHistoryAccess ?? "[]"}, ${row.automationTriggers ?? "[]"})`;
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
              is_archived = ${row.isArchived}, step_history_access = ${row.stepHistoryAccess ?? "[]"},
              automation_triggers = ${row.automationTriggers ?? "[]"}
            WHERE id = ${row.id}`.pipe(
          // Another project took the slug since the check: its unique index refuses this one.
          Effect.catchTags({
            SqlError: (error) =>
              error.reason._tag === "UniqueViolation"
                ? Effect.fail(new Refused({ reason: "slug_taken" }))
                : Effect.die(error),
          }),
        );
      }).pipe(byId.writing),
    /**
     * Locks the project's row until the transaction ends, so that what a change checks of its
     * admins, members and assignees holds until it commits. Changes of one ticket's assignee take
     * it `shared`, so tickets don't wait for one another.
     */
    lock: (projectId: string, mode: "exclusive" | "shared") =>
      (mode === "shared"
        ? sql`SELECT id FROM projects WHERE id = ${projectId} FOR SHARE`
        : sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`
      ).pipe(Effect.asVoid, Effect.orDie),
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
      /** The definition ids of the workflow's steps `userId` is a member of in the project. */
      /** Everyone is a member of the support board's step, stored or not. */
      stepIdsOf: (projectId: string, userId: string) =>
        memberSteps.get(
          `${projectId} ${userId}`,
          sql<{ readonly stepId: string }>`SELECT step_id AS "stepId" FROM step_members
            WHERE project_id = ${projectId} AND user_id = ${userId}`.pipe(
            Effect.map((rows) => [
              ...new Set([
                ...rows.map((row) => row.stepId),
                ...(projectId === SUPPORT_BOARD.projectId ? [SUPPORT_BOARD.stepId] : []),
              ]),
            ]),
            Effect.orDie,
          ),
        ),
      listForUser: (userId: string) =>
        sql<StepMember>`SELECT ${sql.literal(MEMBER_COLUMNS)} FROM step_members
            WHERE user_id = ${userId}`.pipe(
          Effect.map((rows) => [
            ...rows.filter((row) => row.projectId !== SUPPORT_BOARD.projectId),
            { projectId: SUPPORT_BOARD.projectId, stepId: SUPPORT_BOARD.stepId, userId },
          ]),
          Effect.orDie,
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
