import type { ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import {
  ChartRun,
  type ChartRunId,
  type ChartRunStatus,
  StuckPage,
} from "@t45/contracts/models/ChartRun";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

const COLUMNS = `id, automation_id AS "automationId", title, started_by_user_id AS "startedByUserId",
  CASE WHEN step_id IS NULL THEN NULL
    ELSE jsonb_build_object('ticketId', ticket_id, 'stepId', step_id) END AS step,
  is_automatic AS "isAutomatic", started_at AS "startedAt", ended_at AS "endedAt", status`;
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(ChartRun));
const decodeStuckPages = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ actor: Schema.String, ...StuckPage.fields })),
);
const encode = Schema.encodeSync(ChartRun);
const encodeInput = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const select = (where: Fragment) =>
    sql`SELECT ${sql.literal(COLUMNS)} FROM chart_runs WHERE ${where}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.orDie,
    );
  const isOpen = sql`ended_at IS NULL`;
  return {
    /** Its actor has to be there. */
    insert: (run: ChartRun, input: Schema.Json) => {
      const { id, automationId, title, startedByUserId, step, ...rest } = encode(run);
      return sql`INSERT INTO chart_runs (id, automation_id, title, started_by_user_id, ticket_id,
          step_id, is_automatic, input, status, started_at, ended_at)
        VALUES (${id}, ${automationId}, ${title}, ${startedByUserId}, ${step?.ticketId ?? null},
          ${step?.stepId ?? null}, ${rest.isAutomatic}, ${encodeInput(input)}::jsonb, ${rest.status},
          ${rest.startedAt}, ${rest.endedAt})`.pipe(Effect.asVoid, Effect.orDie);
    },
    get: (id: ChartRunId) => Effect.map(select(sql`id = ${id}`), ([run]) => run ?? null),
    /** The data it starts with. */
    getInput: (id: ChartRunId) =>
      sql<{ readonly input: Schema.Json }>`SELECT input FROM chart_runs WHERE id = ${id}`.pipe(
        Effect.map(([row]) => row!.input),
        Effect.orDie,
      ),
    /** Newest first. */
    listForAutomation: (id: ChartAutomationId) =>
      select(sql`automation_id = ${id} ORDER BY started_at DESC, id`),
    /** Oldest first. */
    listForStep: ({ ticketId, stepId }: { readonly ticketId: string; readonly stepId: string }) =>
      select(sql`ticket_id = ${ticketId} AND step_id = ${stepId} ORDER BY started_at, id`),
    listOpen: select(sql`${isOpen} ORDER BY started_at, id`),
    /** The ticket's steps that a run isn't over on. */
    listStepIdsWithOpenRun: (ticketId: string) =>
      sql<{ readonly stepId: string }>`SELECT DISTINCT step_id AS "stepId" FROM chart_runs
        WHERE ticket_id = ${ticketId} AND ${isOpen}`.pipe(
        Effect.map((rows) => new Set(rows.map(({ stepId }) => stepId))),
        Effect.orDie,
      ),
    /** A run that is over stays as it ended. */
    saveStatus: (id: ChartRunId, status: ChartRunStatus, endedAt: DateTime.Utc | null) =>
      sql`UPDATE chart_runs SET status = ${status}, ended_at = ${endedAt && DateTime.formatIso(endedAt)}
        WHERE id = ${id} AND ${isOpen}`.pipe(Effect.asVoid, Effect.orDie),
    saveStuckPage: (actor: string, { html, screenshot }: StuckPage) =>
      sql`INSERT INTO chart_stuck_pages (actor_id, html_id, screenshot_id)
        VALUES (${actor}, ${html}, ${screenshot})`.pipe(Effect.asVoid, Effect.orDie),
    /** By the actors of the run whose step it is. */
    listStuckPages: (id: ChartRunId) =>
      sql`SELECT actor_id AS actor, html_id AS html, screenshot_id AS screenshot
        FROM chart_stuck_pages WHERE starts_with(actor_id, ${`${id}/`})`.pipe(
        Effect.flatMap(decodeStuckPages),
        Effect.map((pages) => new Map(pages.map(({ actor, ...page }) => [actor, page]))),
        Effect.orDie,
      ),
  };
});

export class ChartRunRepository extends Context.Service<
  ChartRunRepository,
  Effect.Success<typeof make>
>()("t45/automations/ChartRunRepository") {}
export const layer = Layer.effect(ChartRunRepository, make);
