import { StepResultVersion } from "@t45/contracts/models/StepResultHistory";
import { CalculationResult } from "@t45/contracts/models/StepCalculator";
import * as DateTime from "effect/DateTime";
import { Comment, Ticket } from "@t45/contracts/models/Workflow";
import { Translations } from "@t45/contracts/models/primitives";
import type { AttachmentId } from "@t45/contracts/models/Attachment";
import { StepSnapshot } from "@t45/contracts/resources/Workflows";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type { Scope } from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import { inJsonList } from "../persistence/JsonList.ts";

const Row = Schema.Struct({
  ...Ticket.fields,
  status: Schema.fromJsonString(Ticket.fields.status),
  steps: Schema.fromJsonString(Ticket.fields.steps),
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const encodeRow = Schema.encodeEffect(Row);
const CommentRow = Schema.Struct({
  ...Comment.fields,
  translations: Schema.optionalKey(Schema.fromJsonString(Translations)),
});
const decodeComments = Schema.decodeUnknownEffect(Schema.Array(CommentRow));
const encodeComment = Schema.encodeEffect(CommentRow);
const SnapshotJson = Schema.fromJsonString(StepSnapshot);
const encodeSnapshot = Schema.encodeEffect(SnapshotJson);
const decodeSnapshot = Schema.decodeUnknownEffect(SnapshotJson);

const StepResultSnapshotJson = Schema.fromJsonString(CalculationResult);
const encodeStepResultSnapshot = Schema.encodeEffect(StepResultSnapshotJson);
const encodeStepResultInputs = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);
const decodeLatestReviews = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      snapshot: Schema.fromJsonString(
        Schema.Struct(Struct.pick(CalculationResult.fields, ["review", "inputRevision"])),
      ),
    }),
  ),
);
const decodeStepResultHistory = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...StepResultVersion.fields,
      snapshot: StepResultSnapshotJson,
    }),
  ),
);

const COLUMNS = `t.id, t.project_id AS "projectId", t.workflow_version_id AS "workflowVersionId",
  t.title, t.description, t.status, t.creator_user_id AS "creatorUserId", t.steps,
  t.created_at AS "createdAt"`;

/** A ticket's columns with its steps' values, proposals and calculations left out, as lists read it. */
const LIGHT_COLUMNS = `t.id, t.project_id AS "projectId", t.workflow_version_id AS "workflowVersionId",
  t.title, '' AS description, t.status, t.creator_user_id AS "creatorUserId",
  t.created_at AS "createdAt",
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', s -> 'id',
      'stepDefinitionId', s -> 'stepDefinitionId',
      'parentStepId', s -> 'parentStepId',
      'assignee', s -> 'assignee',
      'status', s -> 'status',
      'enteredAt', s -> 'enteredAt',
      'values', '{}'::jsonb
    ))
    FROM jsonb_array_elements(t.steps::jsonb) AS s
  ), '[]'::jsonb)::text AS steps`;

const IS_OPEN = `(t.status::jsonb ->> 'type') = 'open'`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const watchers = new Set<{
    readonly ticket: Pick<Ticket, "id" | "projectId">;
    readonly queue: Queue.Queue<void>;
  }>();
  // Each matching view needs at most one pending reread, regardless of the number of writes.
  const publishChange = (id?: string) =>
    sql.afterCommit(
      Effect.sync(() => {
        for (const { ticket, queue } of watchers) {
          if (id === undefined || id === ticket.id || id === ticket.projectId)
            Queue.offerUnsafe(queue, undefined);
        }
      }),
    );
  const read = (where: Fragment) =>
    sql`SELECT ${sql.literal(COLUMNS)} FROM tickets t WHERE ${where}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.orDie,
    );
  const readLight = (where: Fragment) =>
    sql`SELECT ${sql.literal(LIGHT_COLUMNS)} FROM tickets t WHERE ${where}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.orDie,
    );
  const first = Effect.map(([ticket]: ReadonlyArray<Ticket>) => ticket ?? null);

  return {
    publishChange,
    watch: <A, E, R>(
      ticket: Pick<Ticket, "id" | "projectId">,
      read: Effect.Effect<A, E, R>,
      observe?: (notify: () => void) => Effect.Effect<void, never, Scope>,
      initialRead: Effect.Effect<A, E, R> = read,
    ) =>
      Stream.unwrap(
        Effect.acquireRelease(
          Queue.dropping<void>(1).pipe(
            Effect.map((queue) => {
              const watcher = { ticket, queue };
              watchers.add(watcher);
              return watcher;
            }),
          ),
          (watcher) =>
            Effect.sync(() => {
              watchers.delete(watcher);
              Queue.shutdownUnsafe(watcher.queue);
            }),
        ).pipe(
          Effect.tap(
            ({ queue }) =>
              observe?.(() => {
                Queue.offerUnsafe(queue, undefined);
              }) ?? Effect.void,
          ),
          Effect.map(({ queue }) =>
            Stream.concat(
              Stream.fromEffect(initialRead),
              Stream.fromQueue(queue).pipe(Stream.mapEffect(() => read)),
            ),
          ),
        ),
      ),
    transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die })),
    get: (id: string) => read(sql`t.id = ${id}`).pipe(first),
    getByStepId: (stepId: string) =>
      sql`SELECT ${sql.literal(COLUMNS)} FROM ticket_steps ts
          JOIN tickets t ON t.id = ts.ticket_id
        WHERE ts.step_id = ${stepId}`.pipe(Effect.flatMap(decodeRows), Effect.orDie, first),
    listStepSummaries: (stepIds: ReadonlyArray<string>) =>
      stepIds.length === 0
        ? Effect.succeed(
            [] as ReadonlyArray<{
              readonly stepId: string;
              readonly ticketTitle: string;
              readonly workflowVersionId: string;
              readonly stepDefinitionId: string | null;
            }>,
          )
        : sql<{
            readonly stepId: string;
            readonly ticketTitle: string;
            readonly workflowVersionId: string;
            readonly stepDefinitionId: string | null;
          }>`SELECT ts.step_id AS "stepId",
              t.title AS "ticketTitle",
              t.workflow_version_id AS "workflowVersionId",
              ts.step_definition_id AS "stepDefinitionId"
            FROM ticket_steps ts
            JOIN tickets t ON t.id = ts.ticket_id
            WHERE ${inJsonList(sql, "ts.step_id", stepIds)}`.pipe(Effect.orDie),
    /**
     * Loads tickets holding any of `stepIds` with step values/proposals/calculations stripped in
     * SQL, for access and status checks across large lists without transferring megabytes of JSON.
     */
    listLightByStepIds: (stepIds: ReadonlyArray<string>) =>
      stepIds.length === 0
        ? Effect.succeed([] as ReadonlyArray<Ticket>)
        : readLight(
            sql`t.id IN (SELECT DISTINCT ts.ticket_id FROM ticket_steps ts
              WHERE ${inJsonList(sql, "ts.step_id", stepIds)})`,
          ),
    /** The project's tickets whose title holds `query`, newest first. */
    listForProject: (projectId: string, query: string) =>
      read(
        sql`t.project_id = ${projectId} AND strpos(LOWER(t.title), LOWER(${query.trim()})) > 0
          ORDER BY t.created_at DESC, t.id DESC`,
      ),
    listOpen: (projectId: string) =>
      read(
        sql`t.project_id = ${projectId} AND ${sql.literal(IS_OPEN)} ORDER BY t.created_at, t.id`,
      ),
    /** The project's open tickets without their steps' values, for summaries. */
    listOpenSummaries: (projectId: string) =>
      readLight(
        sql`t.project_id = ${projectId} AND ${sql.literal(IS_OPEN)} ORDER BY t.created_at, t.id`,
      ),
    /** The open tickets with a step assigned to `id`, without their steps' values. */
    listOpenInvolving: (id: string) =>
      readLight(
        sql`${sql.literal(IS_OPEN)} AND EXISTS (SELECT 1 FROM ticket_steps ts
            WHERE ts.ticket_id = t.id AND ts.assignee = ${id})
          ORDER BY t.created_at, t.id`,
      ),
    insert: (ticket: Ticket) =>
      Effect.gen(function* () {
        const row = yield* encodeRow(ticket);
        yield* sql`INSERT INTO tickets (id, project_id, workflow_version_id, title, description,
              status, creator_user_id, steps, created_at)
            VALUES (${row.id}, ${row.projectId}, ${row.workflowVersionId}, ${row.title},
              ${row.description}, ${row.status}, ${row.creatorUserId}, ${row.steps}, ${row.createdAt})`;
        yield* publishChange(ticket.id);
      }).pipe(Effect.orDie),
    update: (ticket: Ticket) =>
      Effect.gen(function* () {
        const row = yield* encodeRow(ticket);
        yield* sql`UPDATE tickets SET title = ${row.title}, description = ${row.description},
              status = ${row.status}, steps = ${row.steps}
            WHERE id = ${row.id}`;
        yield* publishChange(ticket.id);
      }).pipe(Effect.orDie),
    /** Puts a ticket on another version of its workflow, as its execution moves there. */
    moveToVersion: (id: string, workflowVersionId: string) =>
      Effect.gen(function* () {
        yield* sql`UPDATE tickets SET workflow_version_id = ${workflowVersionId} WHERE id = ${id}`;
        yield* publishChange(id);
      }).pipe(Effect.orDie),
    comments: (stepId: string) =>
      sql<Record<string, unknown>>`SELECT id, author_id AS "author", body, translations,
            created_at AS "createdAt", step_id AS "stepId"
          FROM workflow_comments WHERE step_id = ${stepId} ORDER BY created_at, seq`.pipe(
        Effect.map((rows) =>
          rows.map(({ translations, ...row }) =>
            translations === null ? row : { ...row, translations },
          ),
        ),
        Effect.flatMap(decodeComments),
        Effect.orDie,
      ),
    /**
     * How many tickets hold the record's key in a list of their steps' values, on a version with a
     * records field of its collection. Completed steps keep their own copy of the records. The path
     * is strict: lax mode unwraps each list before the filter sees it, so no list would match.
     */
    countLinking: (collectionId: string, key: string) =>
      sql<{ readonly count: number }>`SELECT COUNT(*)::int AS count FROM tickets t
          JOIN workflow_versions v ON v.id = t.workflow_version_id
        WHERE jsonb_path_exists(
            v.steps::jsonb,
            '$.** ? (@.type == "records" && @.collectionId == $cid)',
            jsonb_build_object('cid', ${collectionId}::text)
          )
          AND jsonb_path_exists(
            t.steps::jsonb,
            'strict $[*].values.** ? (@.type() == "array")[*] ? (@ == $key)',
            jsonb_build_object('key', ${key}::text)
          )`.pipe(
        Effect.map(([row]) => row!.count),
        Effect.orDie,
      ),
    /**
     * Saves a comment once under its id: `repeated` when the id holds this same comment already,
     * as a repeated request posted it, and `taken` when it holds another.
     */
    insertComment: (ticketId: string, comment: Comment) =>
      Effect.gen(function* () {
        const row = yield* encodeComment(comment);
        const saved = yield* sql`INSERT INTO workflow_comments (id, ticket_id, step_id, author_id,
              body, translations, created_at)
            VALUES (${row.id}, ${ticketId}, ${row.stepId}, ${row.author}, ${row.body},
              ${row.translations ?? null}, ${row.createdAt})
            ON CONFLICT (id) DO NOTHING RETURNING id`;
        if (saved.length === 0) {
          const [same] = yield* sql`SELECT 1 FROM workflow_comments WHERE id = ${row.id}
              AND step_id = ${row.stepId} AND body = ${row.body}
              AND translations IS NOT DISTINCT FROM ${row.translations ?? null}`;
          return same === undefined ? ("taken" as const) : ("repeated" as const);
        }
        yield* publishChange(ticketId);
        return "posted" as const;
      }).pipe(Effect.orDie),
    resultHistory: {
      // Only the newest snapshot participates in deduplication: A → B → A is three calculations.
      append: (
        ticketId: string,
        stepDefinitionId: string,
        items: ReadonlyArray<{ key: string; snapshot: CalculationResult }>,
      ) =>
        Effect.gen(function* () {
          const at = DateTime.formatIso(yield* DateTime.now);
          for (const { key, snapshot } of items) {
            const encoded = yield* encodeStepResultSnapshot(snapshot);
            yield* sql`WITH last AS (
              SELECT snapshot FROM step_result_versions WHERE ticket_id = ${ticketId}
                AND step_definition_id = ${stepDefinitionId} AND result_key = ${key} ORDER BY id DESC LIMIT 1
            ) INSERT INTO step_result_versions(ticket_id, step_definition_id, result_key, recorded_at, snapshot)
              SELECT ${ticketId}, ${stepDefinitionId}, ${key}, ${at}, ${encoded}
              WHERE (${snapshot.sources.length + snapshot.results.length + (snapshot.groups?.length ?? 0) + Number(snapshot.review !== undefined)} > 0
                OR EXISTS (SELECT 1 FROM last))
                AND (SELECT snapshot FROM last) IS DISTINCT FROM ${encoded}`;
          }
        }).pipe(Effect.orDie),
      list: (ticketId: string, stepDefinitionId: string, key: string, limit = -1) =>
        sql`SELECT id, recorded_at AS "recordedAt", snapshot
          FROM step_result_versions WHERE ticket_id = ${ticketId} AND step_definition_id = ${stepDefinitionId}
            AND result_key = ${key} ORDER BY id DESC ${limit < 0 ? sql`` : sql`LIMIT ${limit}`}`.pipe(
          Effect.flatMap(decodeStepResultHistory),
          Effect.orDie,
        ),
      /** The newest result's review and the input revision it was calculated from, without its data. */
      latestReview: (ticketId: string, stepDefinitionId: string, key: string) =>
        sql`SELECT (
              CASE WHEN s ? 'review' THEN jsonb_build_object('review', s -> 'review') ELSE '{}' END
              || CASE WHEN s ? 'inputRevision'
                THEN jsonb_build_object('inputRevision', s -> 'inputRevision') ELSE '{}' END
            )::text AS snapshot
          FROM (SELECT snapshot::jsonb AS s FROM step_result_versions
            WHERE ticket_id = ${ticketId} AND step_definition_id = ${stepDefinitionId}
              AND result_key = ${key} ORDER BY id DESC LIMIT 1) latest`.pipe(
          Effect.flatMap(decodeLatestReviews),
          Effect.map(([row]) => row?.snapshot ?? null),
          Effect.orDie,
        ),
      setInputs: (
        ticketId: string,
        inputs: ReadonlyMap<string, Set<string>>,
        stepDefinitionId: string,
      ) =>
        Effect.gen(function* () {
          const keys = yield* encodeStepResultInputs(
            [...inputs].flatMap(([collection, records]) =>
              [...records].map((key) => [collection, key] as const),
            ),
          );
          yield* sql`DELETE FROM step_result_inputs
            WHERE ticket_id = ${ticketId} AND step_definition_id = ${stepDefinitionId}
            AND (collection_id, record_key) NOT IN
              (SELECT elem ->> 0, elem ->> 1 FROM jsonb_array_elements(${keys}::jsonb) AS elem)`;
          yield* sql`INSERT INTO step_result_inputs
              (collection_id, record_key, ticket_id, step_definition_id)
            SELECT elem ->> 0, elem ->> 1, ${ticketId}, ${stepDefinitionId}
              FROM jsonb_array_elements(${keys}::jsonb) AS elem
            ON CONFLICT DO NOTHING`;
        }).pipe(Effect.orDie),
      calculationsForRecords: (
        records: ReadonlyArray<readonly [collectionId: string, key: string]>,
      ) =>
        Effect.gen(function* () {
          const keys = yield* encodeStepResultInputs(records);
          return yield* sql<{
            id: string;
            projectId: string;
          }>`SELECT DISTINCT inputs.ticket_id AS id, t.project_id AS "projectId"
            FROM jsonb_array_elements(${keys}::jsonb) AS k JOIN step_result_inputs AS inputs
              ON inputs.collection_id = (k ->> 0)
              AND inputs.record_key = (k ->> 1)
            JOIN tickets t ON t.id = inputs.ticket_id
            WHERE inputs.step_definition_id <> ''`;
        }).pipe(Effect.orDie),
      /** Open tickets of a workflow version whose top steps calculate with the agent's script. */
      calculationsForAgent: (agentId: string) =>
        sql<{ id: string; projectId: string }>`SELECT t.id, t.project_id AS "projectId"
          FROM tickets t JOIN workflow_versions v ON v.id = t.workflow_version_id
          WHERE ${sql.literal(IS_OPEN)} AND EXISTS (SELECT 1
            FROM jsonb_array_elements(v.steps::jsonb) AS s
            JOIN automations a ON a.id = (s -> 'calculator' ->> 'id')
            WHERE a.agent_id = ${agentId})`.pipe(Effect.orDie),
    },
    completedSteps: {
      has: (stepId: string) =>
        sql`SELECT 1 FROM completed_steps WHERE step_id = ${stepId}`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        ),
      get: (stepId: string) =>
        sql<{ readonly snapshot: string }>`SELECT snapshot FROM completed_steps
          WHERE step_id = ${stepId}`.pipe(
          Effect.flatMap(([row]) =>
            row === undefined ? Effect.succeed(null) : decodeSnapshot(row.snapshot),
          ),
          Effect.orDie,
        ),
      save: (
        ticketId: string,
        stepId: string,
        snapshot: StepSnapshot,
        attachmentIds: ReadonlyArray<AttachmentId>,
      ) =>
        Effect.gen(function* () {
          const encoded = yield* encodeSnapshot(snapshot);
          yield* sql`INSERT INTO completed_steps (step_id, ticket_id, snapshot)
            VALUES (${stepId}, ${ticketId}, ${encoded})`;
          if (attachmentIds.length > 0)
            yield* sql`INSERT INTO completed_step_files (step_id, attachment_id)
              SELECT ${stepId}, id FROM attachments WHERE ${inJsonList(sql, "id", attachmentIds)}`;
        }).pipe(Effect.orDie),
      holdingFile: (attachmentId: AttachmentId) =>
        sql<{ readonly stepId: string; readonly ticketId: string }>`
          SELECT c.step_id AS "stepId", c.ticket_id AS "ticketId"
          FROM completed_step_files cf JOIN completed_steps c ON c.step_id = cf.step_id
          WHERE cf.attachment_id = ${attachmentId}`.pipe(Effect.orDie),
    },
  };
});

export class TicketRepository extends Context.Service<
  TicketRepository,
  Effect.Success<typeof make>
>()("t45/workflows/TicketRepository") {}
export const layer = Layer.effect(TicketRepository, make);
