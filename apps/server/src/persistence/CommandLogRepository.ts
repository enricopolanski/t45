import type { CurrentActor } from "@t45/contracts/auth/Authorization";
import type { ChatId } from "@t45/contracts/models/Chat";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** One successful command: who ran it, and what it acted on. */
export interface CommandLogEntry {
  /** The command's RPC name. */
  readonly command: string;
  /** The actor who ran the command. */
  readonly actorId: string | null;
  /** On delegated calls, the initiating person, if there is one. */
  readonly initiatorId?: string | null;
  readonly chatId: ChatId | null;
  readonly workflowId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly ticketId?: string | undefined;
  readonly stepId?: string | undefined;
  /** Ids and keys the command was given or made; never field values or free text. */
  readonly details: Readonly<Record<string, unknown>>;
  readonly createdAt: DateTime.Utc;
}

/** Preserve every delegator, including programs between the initiator and the performer. */
export const performedBy = (
  actor: Pick<CurrentActor["Service"], "id" | "authority" | "chatId">,
  details: CommandLogEntry["details"] = {},
) => ({
  actorId: actor.id,
  chatId: actor.chatId ?? null,
  ...(actor.authority?.at(-1)?.kind === "agent"
    ? { initiatorId: actor.authority.find(({ kind }) => kind === "user")?.id ?? null }
    : {}),
  details:
    actor.authority === undefined
      ? details
      : {
          ...details,
          authorityIds: actor.authority.map(({ id }) => id),
        },
});

const decodeDetails = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    /** Appends inside the caller's transaction, so the entry commits with the change it records. */
    append: (entry: CommandLogEntry) =>
      sql`INSERT INTO command_log (command, user_id, agent_id, chat_id, workflow_id, project_id,
            ticket_id, step_id, details, created_at)
          VALUES (${entry.command}, ${entry.initiatorId === undefined ? entry.actorId : entry.initiatorId},
            ${entry.initiatorId === undefined ? null : entry.actorId}, ${entry.chatId},
            ${entry.workflowId ?? null}, ${entry.projectId ?? null}, ${entry.ticketId ?? null},
            ${entry.stepId ?? null}, ${JSON.stringify(entry.details)},
            ${DateTime.formatIso(entry.createdAt)})`.pipe(Effect.asVoid, Effect.orDie),
    /** What was done on one step of a ticket, oldest first: who, when and which command. */
    listForStep: (ticketId: string, stepId: string) =>
      sql<
        Pick<CommandLogEntry, "command" | "actorId"> & {
          readonly details: string;
          readonly createdAt: string;
        }
      >`
          SELECT command, COALESCE(agent_id, user_id) AS "actorId", details, created_at AS "createdAt"
          FROM command_log WHERE ticket_id = ${ticketId} AND step_id = ${stepId} ORDER BY id`.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            ...row,
            details: decodeDetails(row.details),
            createdAt: DateTime.makeUnsafe(row.createdAt),
          })),
        ),
        Effect.orDie,
      ),
  };
});

export class CommandLogRepository extends Context.Service<
  CommandLogRepository,
  Effect.Success<typeof make>
>()("t45/persistence/CommandLogRepository") {}
export const layer = Layer.effect(CommandLogRepository, make);
