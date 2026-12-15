import { CurrentActor } from "@t45/contracts/auth/Authorization";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** One successful command: who it is attributed to, and what it acted on. */
export interface CommandLogEntry {
  /** The command's RPC name. */
  readonly command: string;
  /** The person or agent the command is attributed to. */
  readonly actorId: string | null;
  readonly workflowId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly ticketId?: string | undefined;
  readonly stepId?: string | undefined;
  /** Ids and keys the command was given or made; never field values or free text. */
  readonly details: Readonly<Record<string, unknown>>;
}

const Details = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const encodeDetails = Schema.encodeSync(Details);
const decodeDetails = Schema.decodeUnknownSync(Details);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  /**
   * The conversation a run works in: the root of its tree when a person's conversation is, read
   * as the entry is written, since deleting the conversation later cuts its runs off from it.
   */
  const findConversationId = (executionId: string) =>
    sql<{ readonly chatId: string }>`SELECT o.chat_id AS "chatId" FROM executions e
        JOIN chat_origins o ON o.chat_id = e.root_id AND o.owner_user_id IS NOT NULL
      WHERE e.id = ${executionId}`.pipe(Effect.map(([row]) => row?.chatId ?? null));
  return {
    /**
     * Appends inside the caller's transaction, so the entry commits with the change it records.
     * When the entry's actor made the request with an agent run's token, it also names the run's
     * agent, its execution (`chat_id`), and in `details` the chain the run acts for and the
     * conversation it works in, if any. An entry about someone other than the request's caller,
     * such as the assignee of a run that entering a step starts, names them alone.
     */
    append: Effect.fnUntraced(function* (entry: CommandLogEntry) {
      const caller = Option.getOrUndefined(yield* Effect.serviceOption(CurrentActor));
      const run =
        caller?.id === entry.actorId && caller.chatId !== undefined && caller.grant !== undefined
          ? { agentId: caller.id, executionId: caller.chatId, chain: caller.grant.chain }
          : null;
      const conversationId = run === null ? null : yield* findConversationId(run.executionId);
      const details =
        run === null
          ? entry.details
          : {
              ...entry.details,
              chain: run.chain,
              ...(conversationId === null ? {} : { conversationId }),
            };
      yield* sql`INSERT INTO command_log (command, user_id, agent_id, chat_id, workflow_id,
            project_id, ticket_id, step_id, details, created_at)
          VALUES (${entry.command}, ${entry.actorId}, ${run?.agentId ?? null},
            ${run?.executionId ?? null}, ${entry.workflowId ?? null}, ${entry.projectId ?? null},
            ${entry.ticketId ?? null}, ${entry.stepId ?? null}, ${encodeDetails(details)},
            ${DateTime.formatIso(yield* DateTime.now)})`;
    }, Effect.orDie),
    /**
     * What was done on one step of a ticket, oldest first: who, when and which command. Entries
     * from before agents were actors keep the person an agent worked for in `user_id`, and the
     * agent who acted in `agent_id`.
     */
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
