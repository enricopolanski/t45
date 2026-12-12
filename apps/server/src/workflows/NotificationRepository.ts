import { Notification, type NotificationKind } from "@t45/contracts/models/Notification";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Notification.fields,
      projectName: Schema.String,
      ticketTitle: Schema.NullOr(Schema.String),
      workflowVersionId: Schema.NullOr(Schema.String),
      stepDefinitionId: Schema.NullOr(Schema.String),
      unread: Schema.Number,
    }),
  ),
);
const encodeRow = Schema.encodeEffect(Notification);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    insert: (userId: string, notification: Notification) =>
      Effect.gen(function* () {
        const row = yield* encodeRow(notification);
        yield* sql`INSERT INTO workflow_notifications (id, user_id, kind, project_id, step_id, created_at)
          VALUES (${row.id}, ${userId}, ${row.kind}, ${row.projectId}, ${row.stepId}, ${row.createdAt})`;
      }).pipe(Effect.orDie),
    /** Count the whole inbox in the same snapshot as its newest page. */
    list: (userId: string, limit: number) =>
      sql`SELECT n.id, n.kind, n.step_id AS "stepId", n.project_id AS "projectId",
          n.read_at IS NOT NULL AS "isRead", n.created_at AS "createdAt",
          p.name AS "projectName", t.title AS "ticketTitle",
          t.workflow_version_id AS "workflowVersionId", ts.step_definition_id AS "stepDefinitionId",
          (COUNT(*) FILTER (WHERE n.read_at IS NULL) OVER ())::int AS unread
        FROM workflow_notifications n JOIN projects p ON p.id = n.project_id
        LEFT JOIN ticket_steps ts ON ts.step_id = n.step_id
        LEFT JOIN tickets t ON t.id = ts.ticket_id
        WHERE n.user_id = ${userId} ORDER BY n.created_at DESC, n.seq DESC LIMIT ${limit}`.pipe(
        Effect.flatMap(decodeRows),
        Effect.orDie,
      ),
    hasUnreadNotice: (input: { userId: string; kind: NotificationKind; projectId: string }) =>
      sql`SELECT id FROM workflow_notifications WHERE user_id = ${input.userId}
        AND kind = ${input.kind} AND project_id = ${input.projectId}
        AND step_id IS NULL AND read_at IS NULL LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    markRead: (id: string, userId: string) =>
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const rows =
          yield* sql`UPDATE workflow_notifications SET read_at = COALESCE(read_at, ${now})
        WHERE id = ${id} AND user_id = ${userId} RETURNING id`.pipe(Effect.orDie);
        return rows.length > 0;
      }),
    remove: (id: string, userId: string) =>
      sql`DELETE FROM workflow_notifications WHERE id = ${id} AND user_id = ${userId}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
  };
});

export class NotificationRepository extends Context.Service<
  NotificationRepository,
  Effect.Success<typeof make>
>()("t45/workflows/NotificationRepository") {}

export const layer = Layer.effect(NotificationRepository, make);
