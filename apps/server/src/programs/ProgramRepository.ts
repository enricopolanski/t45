import { ChatId } from "@t45/contracts/models/Chat";
import {
  Execution,
  Program,
  ProgramChart,
  ProgramEvent,
  ProgramProtocol,
  WorkflowTarget,
} from "@t45/contracts/models/Program";
import { StringId } from "@t45/contracts/models/primitives";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import { inJsonList } from "../persistence/JsonList.ts";

const Definition = Schema.Struct({
  ...Program.fields,
  creatorId: StringId,
  chart: ProgramChart,
});
const Actor = Schema.Struct({
  execution: Execution,
  authorityIds: Schema.Array(StringId),
  protocol: ProgramProtocol,
  parentId: Schema.optionalKey(StringId),
  expectsResult: Schema.optionalKey(Schema.Boolean),
  phase: Schema.optionalKey(
    Schema.Struct({
      handle: Schema.String,
      snapshot: Schema.String,
      revision: Schema.String,
    }),
  ),
  snapshot: Schema.optionalKey(Schema.String),
  chatId: Schema.optionalKey(ChatId),
  script: Schema.optionalKey(
    Schema.Struct({
      inputs: Schema.Record(Schema.String, Schema.Json),
      revision: Schema.String,
    }),
  ),
});
export type Actor = typeof Actor.Type;

/** A tree is locked as one unit. Delivering a child result and its parent's reaction commit together. */
const Tree = Schema.Struct({
  id: StringId,
  owner: Schema.Array(StringId),
  initiatorChatId: Schema.optionalKey(ChatId),
  target: Schema.optionalKey(WorkflowTarget),
  actors: Schema.Array(Actor),
});
export type Tree = typeof Tree.Type;

const Delivery = Schema.Struct({
  target: WorkflowTarget,
  execution: Execution,
  event: Schema.optionalKey(ProgramEvent),
});
export type Delivery = typeof Delivery.Type;

const encodeDefinition = Schema.encodeSync(Schema.fromJsonString(Definition));
const decodeDefinition = Schema.decodeUnknownSync(Schema.fromJsonString(Definition));
const encodeState = Schema.encodeSync(Schema.fromJsonString(Tree));
const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(Tree));
const encodeDelivery = Schema.encodeSync(Schema.fromJsonString(Delivery));
const decodeDelivery = Schema.decodeUnknownSync(Schema.fromJsonString(Delivery));

export const makeProgramRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const read = (where: Fragment, lock = false) =>
    sql<{ state: string }>`SELECT state FROM program_executions WHERE ${where}
      ORDER BY id ${lock ? sql.literal("FOR UPDATE") : sql.literal("")}`.pipe(
      Effect.map((rows) => rows.map(({ state }) => decodeState(state))),
      Effect.orDie,
    );
  const first = Effect.map((trees: ReadonlyArray<Tree>) => trees[0] ?? null);
  const save = (tree: Tree) => {
    const running = tree.actors.filter(({ execution }) => execution.status === "running");
    const chats = running.flatMap(({ chatId }) => (chatId === undefined ? [] : [chatId]));
    if (tree.initiatorChatId !== undefined) chats.push(tree.initiatorChatId);
    return sql`INSERT INTO program_executions (id, ticket_id, step_id, slot, is_spawned, running, chat_ids, pending_scripts, state)
      VALUES (${tree.id}, ${tree.target?.ticketId ?? null}, ${tree.target?.stepId ?? null}, ${tree.target?.slot ?? null},
        ${tree.target?.isSpawned ?? false}, ${running.length > 0}, ${JSON.stringify(chats)}::jsonb, ${running.some((actor) => actor.script !== undefined)}, ${encodeState(tree)})
      ON CONFLICT (id) DO UPDATE SET running = excluded.running, chat_ids = excluded.chat_ids,
        pending_scripts = excluded.pending_scripts, state = excluded.state`.pipe(
      Effect.asVoid,
      Effect.orDie,
    );
  };

  return {
    insert: (definition: typeof Definition.Type) =>
      sql`INSERT INTO programs (id, definition) VALUES (${definition.id}, ${encodeDefinition(definition)})`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    list: sql<{ definition: string }>`SELECT definition FROM programs ORDER BY id`.pipe(
      Effect.map((rows) => rows.map(({ definition }) => decodeDefinition(definition))),
      Effect.orDie,
    ),
    getDefinition: (id: string) =>
      sql<{ definition: string }>`SELECT definition FROM programs WHERE id = ${id}`.pipe(
        Effect.map(([row]) => (row === undefined ? null : decodeDefinition(row.definition))),
        Effect.orDie,
      ),
    get: (id: string, lock = false) => read(sql`id = ${id}`, lock).pipe(first),
    save,
    forChat: (chatId: ChatId) => read(sql`running AND chat_ids ? ${chatId}`, true),
    forCalls: (ids: ReadonlyArray<string>) => read(inJsonList(sql, "id", ids)),
    /** Adopt pre-actor calls once, including a result already taken from the outbox this turn. */
    priorCalls: (id: string, delivering?: string) =>
      sql<{
        priorId: string;
        stepId: string;
        slot: string;
        isSpawned: boolean;
      }>`SELECT id AS "priorId", step_id AS "stepId", slot, is_spawned AS "isSpawned"
        FROM program_executions WHERE ticket_id = ${id} AND (
          running OR (
            (id = ${delivering ?? null} OR id IN (
              SELECT message::jsonb #>> '{execution,id}' FROM program_deliveries WHERE ticket_id = ${id}
            )) AND NOT jsonb_path_exists(state::jsonb,
              '$.actors[*].execution ? (@.id == $id && @.status == "stopped")',
              jsonb_build_object('id', id))
          )
        ) ORDER BY running DESC`.pipe(Effect.orDie),
    pendingScripts: read(sql`pending_scripts`),
    enqueue: (message: Delivery) =>
      sql`INSERT INTO program_deliveries (ticket_id, message) VALUES (${message.target.ticketId}, ${encodeDelivery(message)})`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    pendingTickets: sql<{
      id: string;
    }>`SELECT DISTINCT ticket_id AS id FROM program_deliveries`.pipe(Effect.orDie),
    /** The caller consumes the message and updates the ticket in this same transaction. */
    take: (ticketId: string) =>
      sql<{ message: string }>`DELETE FROM program_deliveries WHERE id = (
        SELECT id FROM program_deliveries WHERE ticket_id = ${ticketId} ORDER BY id LIMIT 1 FOR UPDATE
      ) RETURNING message`.pipe(
        Effect.map(([row]) => (row === undefined ? null : decodeDelivery(row.message))),
        Effect.orDie,
      ),
  };
});
