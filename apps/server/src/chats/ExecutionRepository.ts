import type { ChatId, ChatStatus } from "@t45/contracts/models/Chat";
import type { RunQueue } from "@t45/contracts/models/Automation";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { inJsonList } from "../persistence/JsonList.ts";

export interface Execution {
  readonly id: string;
  readonly chatId: ChatId;
}

interface Admission extends Execution {
  readonly queue: string | null;
  readonly maxRuns: number | null;
  readonly isWaiting: boolean;
  readonly wasWaiting: boolean;
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    /** Subsequent inputs belong to the same execution until it commits its last input. */
    enqueue: (chatId: ChatId, at: string, queue?: RunQueue) =>
      sql`WITH posted AS (
        UPDATE chats SET status = 'running', updated_at = ${at} WHERE id = ${chatId} RETURNING id
      )
      INSERT INTO chat_executions (chat_id, queue_name, max_runs, state)
        SELECT id, ${queue?.name ?? null}, ${queue?.maxRuns ?? null}, 'queued' FROM posted
        ON CONFLICT (chat_id) DO NOTHING RETURNING id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    /**
     * One dispatcher per instance admits in arrival order, skipping queues at capacity. The
     * limit belongs to the candidate, so a later run with a higher limit can still start.
     * A chat's previous runner stream must close before a new one can use its session.
     */
    admit: (running: ReadonlyArray<ChatId>) =>
      sql<Admission>`WITH candidates AS (
        SELECT id, state, queue_name IS NOT NULL AND (
          SELECT count(*) FROM chat_executions active
          WHERE active.queue_name = job.queue_name AND active.state = 'dispatched'
        ) >= max_runs AS is_full
        FROM chat_executions job
        WHERE state <> 'dispatched' AND NOT (${inJsonList(sql, "chat_id", running)})
      ), next AS (
        SELECT * FROM candidates WHERE state = 'queued' OR NOT is_full ORDER BY id LIMIT 1
      )
      UPDATE chat_executions job
        SET state = CASE WHEN next.is_full THEN 'waiting' ELSE 'dispatched' END
        FROM next WHERE job.id = next.id AND job.state = next.state
        RETURNING job.id::text, job.chat_id AS "chatId", job.queue_name AS queue,
          job.max_runs AS "maxRuns", next.is_full AS "isWaiting", next.state = 'waiting' AS "wasWaiting"`.pipe(
        Effect.map(([job]) => job ?? null),
        Effect.orDie,
      ),
    /** Fence a late runner response from a later execution of the same chat. */
    isCurrent: ({ id, chatId }: Execution) =>
      sql`SELECT 1 FROM chat_executions
          WHERE chat_id = ${chatId} AND id = ${id} AND state = 'dispatched'`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    resume: ({ id }: Execution) =>
      sql`UPDATE chat_executions SET state = 'queued', id = DEFAULT WHERE id = ${id}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    dispatched: sql<Execution>`SELECT id::text, chat_id AS "chatId" FROM chat_executions
      WHERE state = 'dispatched' ORDER BY chat_executions.id`.pipe(Effect.orDie),
    /** Only the first terminal transition releases capacity and owes a delivery to the parent. */
    finish: (chatId: ChatId, status: Exclude<ChatStatus, "running"> | null, at: string) =>
      sql`WITH finished AS (
        UPDATE chats SET status = ${status}, updated_at = ${at}
        WHERE id = ${chatId} AND status = 'running' RETURNING id
      ), released AS (
        DELETE FROM chat_executions WHERE chat_id IN (SELECT id FROM finished)
      )
      INSERT INTO chat_ends (chat_id) SELECT id FROM finished RETURNING id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    hasPendingEnd: (chatId: ChatId) =>
      sql`SELECT 1 FROM chat_ends WHERE chat_id = ${chatId} LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    pending: sql<Execution>`SELECT id::text, chat_id AS "chatId" FROM chat_ends
      ORDER BY chat_ends.id`.pipe(Effect.orDie),
    /** Taken inside the receiving actor's transaction, so rollback leaves the event pending. */
    receive: ({ id }: Execution) =>
      sql`DELETE FROM chat_ends WHERE id = ${id} RETURNING chat_id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
  };
});
