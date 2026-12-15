/**
 * What T45 stores for its chats: the chats, the inputs sent to them, the OpenCode sessions and
 * messages their executions wrote, and the VM disk the last finished one left, a file in the
 * server's state folder. The questions a running execution's VM is waiting on are kept in memory,
 * since they go with the VM.
 */
import { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import type * as Statement from "effect/sql/Statement";
import {
  AutomationOrigin,
  ChatOrigin,
  runStatusOf,
  Trigger,
} from "@t45/contracts/models/ChatOrigin";
import { ChatSummary, PendingInput } from "@t45/contracts/resources/Chats";
import { isSettled } from "@t45/contracts/resources/Runner";
import type { Agent } from "@t45/contracts/models/Agent";
import { RUN_REPORTS } from "@t45/contracts/models/Collection";
import type { AutomationId } from "@t45/contracts/models/Automation";
import {
  Chat,
  type ChatId,
  ChatStatus,
  Input,
  type InputId,
  InputPayload,
  Report,
} from "@t45/contracts/models/Chat";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";

import type { Member } from "./ChatService.ts";
import { inputMessageId, isInputMessage, rootSessionId } from "./ChatIds.ts";
import { inJsonList } from "../persistence/JsonList.ts";

const SessionRow = Schema.Struct({
  sessionId: Schema.String,
  parentSessionId: Schema.NullOr(Schema.String),
  info: Schema.fromJsonString(Session.Info),
});
type SessionRow = typeof SessionRow.Type;

export interface MessageRow {
  readonly sessionId: string;
  readonly messageId: string;
  readonly ordinal: number;
  readonly json: string;
  readonly isLive: number;
}

const decodeOrigin = Schema.decodeUnknownEffect(ChatOrigin);
const decodeTranscriptMessage = Schema.decodeEffect(Schema.fromJsonString(SessionMessage.Info));
const encodeTrigger = Schema.encodeSync(Schema.fromJsonString(Trigger));
const AutomatedRow = Schema.Struct({
  origin: AutomationOrigin,
  agentId: Chat.fields.agentId,
  title: Schema.NullOr(Schema.String),
  chatStatus: Schema.NullOr(ChatStatus),
  startedAt: Schema.DateTimeUtcFromString,
  endedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  latestReport: Schema.NullOr(Report),
});
const decodeAutomatedRows = Schema.decodeUnknownEffect(Schema.Array(AutomatedRow));
const decodeAutomatedRowsWithUsage = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...AutomatedRow.fields,
      report: Schema.NullOr(Schema.String),
      reportDe: Schema.NullOr(Schema.String),
      reportIt: Schema.NullOr(Schema.String),
      usage: Schema.Struct(Struct.pick(Session.Info.fields, ["cost", "tokens"])),
    }),
  ),
);
/** An automation's run as its chat and origin stand. */
const toRun = <Row extends typeof AutomatedRow.Type>({
  origin: { chatId, trigger },
  chatStatus,
  ...run
}: Row) => ({ ...run, chatId, trigger, status: runStatusOf(chatStatus) });
/**
 * What a chat used, summed over its messages: a session's own total comes only once its execution
 * finishes, so a stopped run would show none.
 */
const USAGE = `(SELECT jsonb_build_object(
  'cost', COALESCE(SUM(m.cost), 0),
  'tokens', jsonb_build_object(
    'input', COALESCE(SUM(m.tokens_input), 0),
    'output', COALESCE(SUM(m.tokens_output), 0),
    'reasoning', COALESCE(SUM(m.tokens_reasoning), 0),
    'cache', jsonb_build_object(
      'read', COALESCE(SUM(m.tokens_cache_read), 0),
      'write', COALESCE(SUM(m.tokens_cache_write), 0))))
  FROM chat_messages m WHERE m.chat_id = c.id)`;

const usageOf = (message: SessionMessage.Info) => {
  if (message.type !== "assistant") {
    return { cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  }
  return {
    cost: message.cost ?? 0,
    input: message.tokens?.input ?? 0,
    output: message.tokens?.output ?? 0,
    reasoning: message.tokens?.reasoning ?? 0,
    cacheRead: message.tokens?.cache.read ?? 0,
    cacheWrite: message.tokens?.cache.write ?? 0,
  };
};

const makeOrigins = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const select = (where: Statement.Fragment) =>
    sql<{ readonly origin: unknown }>`SELECT jsonb_build_object('chatId', chat_id,
      'kind', CASE WHEN owner_user_id IS NULL THEN 'automation' ELSE 'conversation' END,
      'ownerUserId', owner_user_id, 'projectId', project_id, 'stepId', step_id,
      'trigger', trigger) AS origin
      FROM chat_origins WHERE ${where}`.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeOrigin(row.origin))),
      Effect.orDie,
    );
  const get = (chatId: ChatId) =>
    select(sql`chat_id = ${chatId}`).pipe(Effect.map((rows) => rows[0] ?? null));
  const runColumns = sql.literal(`jsonb_build_object('kind', 'automation', 'chatId', o.chat_id,
      'trigger', o.trigger) AS origin,
    c.title AS "title", c.agent_id AS "agentId", c.status AS "chatStatus", c.created_at AS "startedAt",
    CASE WHEN c.status = 'running' THEN NULL ELSE c.updated_at END AS "endedAt",
    (c.reports -> -1) AS "latestReport"`);
  return {
    get,
    insert: (origin: ChatOrigin) =>
      sql`INSERT INTO chat_origins (chat_id, owner_user_id, project_id, step_id, trigger)
      VALUES (${origin.chatId}, ${origin.kind === "conversation" ? origin.ownerUserId : null},
        ${origin.kind === "conversation" ? origin.projectId : null},
        ${origin.kind === "conversation" ? origin.stepId : null},
        ${origin.kind === "automation" ? encodeTrigger(origin.trigger) : null}::jsonb)`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    /** The conversations `ownerUserId` holds on a ticket step, latest first. */
    listOnStep: (ownerUserId: string, stepId: string) =>
      sql<{
        readonly chatId: ChatId;
        readonly agentId: string;
        readonly title: string | null;
      }>`SELECT
          o.chat_id AS "chatId", c.agent_id AS "agentId", c.title AS "title" FROM chat_origins o
          JOIN chats c ON c.id = o.chat_id
          WHERE o.owner_user_id = ${ownerUserId} AND o.step_id = ${stepId}
          ORDER BY c.created_at DESC, c.id DESC`.pipe(Effect.orDie),
    /** The ticket's steps that currently have a running automation chat. */
    runningStepIds: (ticketId: string) =>
      sql<{ readonly stepId: string }>`SELECT DISTINCT (o.trigger ->> 'stepId') AS "stepId"
        FROM chat_origins o JOIN chats c ON c.id = o.chat_id
        WHERE o.trigger IS NOT NULL AND c.status = 'running'
          AND (o.trigger ->> 'ticketId') = ${ticketId}
          AND (o.trigger ->> 'stepId') IS NOT NULL`.pipe(
        Effect.map((rows) => new Set(rows.map((row) => row.stepId))),
        Effect.orDie,
      ),
    /** A step's automation runs, oldest first, with what each used and the report it wrote. */
    listByTrigger: (reference: { readonly ticketId: string; readonly stepId: string }) =>
      sql`SELECT ${runColumns}, ${sql.literal(USAGE)} AS usage,
          (r.field_values ->> ${RUN_REPORTS.contentFieldId}) AS report,
          (r.field_values ->> ${RUN_REPORTS.translationFieldIds.de}) AS "reportDe",
          (r.field_values ->> ${RUN_REPORTS.translationFieldIds.it}) AS "reportIt"
        FROM chat_origins o JOIN chats c ON c.id = o.chat_id
        LEFT JOIN collection_records r
          ON r.collection_id = ${RUN_REPORTS.collectionId} AND r.key = o.chat_id
        WHERE o.trigger IS NOT NULL
          AND (o.trigger ->> 'ticketId') = ${reference.ticketId}
          AND (o.trigger ->> 'stepId') = ${reference.stepId}
        ORDER BY c.created_at, c.id`.pipe(
        Effect.flatMap(decodeAutomatedRowsWithUsage),
        Effect.map((rows) =>
          rows.map(({ usage, report, reportDe, reportIt, ...row }) => ({
            ...toRun(row),
            ...usage,
            // Reports written before they came in German and Italian have only their English.
            report:
              report === null
                ? null
                : reportDe === null || reportIt === null
                  ? { message: report }
                  : { message: report, translations: { de: reportDe, it: reportIt } },
          })),
        ),
        Effect.orDie,
      ),
    /** Whether a run of the automation started off any step is still going. */
    isRunningOffSteps: (automationId: string) =>
      sql<{ readonly found: number }>`SELECT 1 AS found
        FROM chat_origins o JOIN chats c ON c.id = o.chat_id
        WHERE o.trigger IS NOT NULL AND c.status = 'running'
          AND (o.trigger ->> 'type') NOT IN ('step', 'agent')
          AND (o.trigger ->> 'automationId') = ${automationId}
        LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    /** The running runs that the chat's agent started. */
    listRunningChildren: (parentChatId: ChatId) =>
      sql<{ readonly chatId: ChatId }>`SELECT o.chat_id AS "chatId"
        FROM chat_origins o JOIN chats c ON c.id = o.chat_id
        WHERE o.trigger IS NOT NULL AND c.status = 'running'
          AND (o.trigger ->> 'parentChatId') = ${parentChatId}`.pipe(
        Effect.map((rows) => rows.map(({ chatId }) => chatId)),
        Effect.orDie,
      ),
    /** The newest run a webhook request started with this reference. */
    latestByReference: (reference: string) =>
      sql<{ readonly chatId: ChatId; readonly automationId: AutomationId }>`SELECT
          o.chat_id AS "chatId", (o.trigger ->> 'automationId') AS "automationId"
        FROM chat_origins o JOIN chats c ON c.id = o.chat_id
        WHERE (o.trigger ->> 'reference') = ${reference} AND c.deleted_at IS NULL
        ORDER BY c.created_at DESC, c.id DESC LIMIT 1`.pipe(
        Effect.map((rows) => rows[0] ?? null),
        Effect.orDie,
      ),
    /** Keeps the result a run returned, replacing the one it returned before. */
    saveResult: (chatId: ChatId, result: Schema.Json) =>
      sql`UPDATE chat_origins SET result = ${JSON.stringify(result)} WHERE chat_id = ${chatId}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    /** The result a run returned, if any. */
    result: (chatId: ChatId) =>
      sql<{ readonly result: string | null }>`SELECT result FROM chat_origins
        WHERE chat_id = ${chatId}`.pipe(
        Effect.map(([row]): Schema.Json | null =>
          row?.result == null ? null : (JSON.parse(row.result) as Schema.Json),
        ),
        Effect.orDie,
      ),
    /** Every automation run, on a step or not, newest first. */
    listAutomated: sql`SELECT ${runColumns}
        FROM chat_origins o JOIN chats c ON c.id = o.chat_id
        WHERE o.trigger IS NOT NULL
        ORDER BY c.created_at DESC, c.id DESC`.pipe(
      Effect.flatMap(decodeAutomatedRows),
      Effect.map((rows) => rows.map(toRun)),
      Effect.orDie,
    ),
  };
});

const CHAT_COLUMNS = `id, agent_id AS "agentId", title, status, reports, updated_at AS "lastActivityAt"`;

const reportsColumn = Schema.NullOr(Schema.Array(Report));
const decodeChat = Schema.decodeUnknownEffect(
  Schema.Struct({ ...Chat.fields, reports: reportsColumn }),
);
const decodeSummaries = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...ChatSummary.fields,
      reports: reportsColumn,
      // The ticket step a conversation is held on, which decides who still reads it.
      stepId: Schema.NullOr(Schema.String),
    }),
  ),
);
const encodeReport = Schema.encodeSync(Schema.fromJsonString(Report));

const MESSAGE_COLUMNS = `session_id AS "sessionId", message_id AS "messageId", ordinal, json, is_live AS "isLive"`;

const SESSION_COLUMNS = `session_id AS "sessionId", parent_session_id AS "parentSessionId",
  info_json AS "info"`;

const INPUT_COLUMNS = `input_id AS "inputId", ordinal, payload_json AS "payload", state,
  created_at AS "createdAt"`;

const InputRow = Schema.Struct({ ...Input.fields, payload: Schema.fromJsonString(InputPayload) });
const decodeInputs = Schema.decodeUnknownEffect(Schema.Array(InputRow));
const decodePendingInputs = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...InputRow.fields, state: PendingInput.fields.state })),
);

const inputsOf = (rows: ReadonlyArray<unknown>) => decodeInputs(rows).pipe(Effect.orDie);
const encodePayload = Schema.encodeSync(Schema.fromJsonString(InputPayload));

const decodeSessions = Schema.decodeUnknownEffect(Schema.Array(SessionRow));
const encodeSessionInfo = Schema.encodeSync(Schema.fromJsonString(Session.Info));

const encodeMessage = Schema.encodeSync(Schema.fromJsonString(SessionMessage.Info));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const origins = yield* makeOrigins;
  const chatColumns = sql.literal(CHAT_COLUMNS);
  const inputColumns = sql.literal(INPUT_COLUMNS);
  const messageColumns = sql.literal(MESSAGE_COLUMNS);
  /** The forms each running execution's VM lists, by chat. */
  const questions = new Map<ChatId, ReadonlyArray<Form.Info>>();
  const formKeys = (forms: ReadonlyArray<Form.Info>) =>
    forms
      .map((form) => `${form.sessionID} ${form.id}`)
      .toSorted()
      .join("\n");
  const sessionColumns = sql.literal(SESSION_COLUMNS);
  const get = (chatId: ChatId) =>
    sql`SELECT ${chatColumns} FROM chats WHERE id = ${chatId} AND deleted_at IS NULL`.pipe(
      Effect.flatMap(([row]) => (row === undefined ? Effect.succeed(null) : decodeChat(row))),
      Effect.orDie,
    );

  return {
    get,
    appendReport: (chatId: ChatId, report: Report) =>
      sql`UPDATE chats SET reports = COALESCE(reports, '[]'::jsonb) || jsonb_build_array(${encodeReport(report)}::jsonb)
        WHERE id = ${chatId} AND status = 'running' AND deleted_at IS NULL
        RETURNING id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    origins,
    measurement: (chatId: ChatId) =>
      sql<{ readonly cost: number }>`SELECT COALESCE(SUM(m.cost), 0) AS cost
        FROM chat_messages m WHERE m.chat_id = ${chatId}`.pipe(
        Effect.map(([row]) => row?.cost ?? 0),
        Effect.orDie,
      ),
    transcript: (chatId: ChatId) =>
      sql<{
        readonly json: string;
        readonly sessionId: string;
      }>`SELECT json, session_id AS "sessionId"
        FROM chat_messages WHERE chat_id = ${chatId} ORDER BY seq`.pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(rows, ({ json, sessionId }) =>
            decodeTranscriptMessage(json).pipe(Effect.map((message) => ({ sessionId, message }))),
          ),
        ),
        Effect.orDie,
      ),
    insert: (row: {
      readonly id: ChatId;
      readonly agentId: Agent["id"];
      readonly title: string | null;
      readonly at: string;
    }) =>
      sql`INSERT INTO chats (id, agent_id, title, created_at, updated_at)
        VALUES (${row.id}, ${row.agentId}, ${row.title},
          ${row.at}, ${row.at})`.pipe(Effect.asVoid, Effect.orDie),
    list: (member: Member) =>
      sql`SELECT c.id, c.agent_id AS "agentId", c.title, c.status, c.reports, c.updated_at AS "lastActivityAt",
          a.name AS "agentName", o.project_id AS "projectId", p.name AS "projectName",
          o.step_id AS "stepId"
        FROM chats c JOIN chat_origins o ON o.chat_id = c.id
          LEFT JOIN agents a ON a.id = c.agent_id LEFT JOIN projects p ON p.id = o.project_id
        WHERE c.deleted_at IS NULL AND o.owner_user_id = ${member.userId}
        ORDER BY c.updated_at DESC, c.id DESC`.pipe(Effect.flatMap(decodeSummaries), Effect.orDie),
    exists: (chatId: ChatId) =>
      sql`SELECT id FROM chats WHERE id = ${chatId}`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    rename: (chatId: ChatId, title: string) =>
      sql`UPDATE chats SET title = ${title} WHERE id = ${chatId}`.pipe(Effect.asVoid, Effect.orDie),
    setTitleIfUntitled: (chatId: ChatId, title: string) =>
      sql`UPDATE chats SET title = ${title} WHERE id = ${chatId} AND title IS NULL`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    /** An input owes the chat an execution. */
    markRunning: (chatId: ChatId, at: string) =>
      sql`UPDATE chats SET status = 'running', updated_at = ${at}
        WHERE id = ${chatId}`.pipe(Effect.asVoid, Effect.orDie),
    /**
     * Moves a chat whose execution is owed (running, or uncertain until someone settles it) to
     * `status`, and its latest activity to `at` when given; false when nothing changed, as for a
     * chat a stop already ended.
     */
    setStatus: (chatId: ChatId, status: Exclude<ChatStatus, "running"> | null, at: string | null) =>
      sql<{ readonly id: string }>`UPDATE chats SET status = ${status},
          updated_at = COALESCE(${at}, updated_at)
        WHERE id = ${chatId} AND status IN ('running', 'uncertain')
        RETURNING id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    markDeleted: (chatId: ChatId, at: string) =>
      sql`UPDATE chats SET deleted_at = ${at} WHERE id = ${chatId}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    finishDelete: (chatId: ChatId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM chat_messages WHERE chat_id = ${chatId}`;
            yield* sql`DELETE FROM chat_sessions WHERE chat_id = ${chatId}`;
            yield* sql`DELETE FROM chat_inputs WHERE chat_id = ${chatId}`;
          }),
        )
        .pipe(Effect.orDie),

    input: (chatId: ChatId, inputId: InputId) =>
      sql`SELECT ${inputColumns} FROM chat_inputs
        WHERE chat_id = ${chatId} AND input_id = ${inputId}`.pipe(
        Effect.orDie,
        Effect.flatMap(inputsOf),
        Effect.map(([input]) => input ?? null),
      ),
    firstInput: (chatId: ChatId) =>
      sql`SELECT ${inputColumns} FROM chat_inputs WHERE chat_id = ${chatId}
        ORDER BY ordinal LIMIT 1`.pipe(
        Effect.orDie,
        Effect.flatMap(inputsOf),
        Effect.map(([input]) => input?.payload ?? null),
      ),
    addInput: (
      chatId: ChatId,
      input: {
        readonly inputId: InputId;
        readonly payload: InputPayload;
        readonly at: string;
      },
    ) =>
      sql`INSERT INTO chat_inputs (chat_id, input_id, ordinal, payload_json, created_at)
        SELECT ${chatId}, ${input.inputId},
          COALESCE((SELECT MAX(ordinal) + 1 FROM chat_inputs WHERE chat_id = ${chatId}), 0),
          ${encodePayload(input.payload)}, ${input.at}`.pipe(Effect.asVoid, Effect.orDie),
    /**
     * The chat's inputs not in its conversation yet, oldest first: those a turn left interrupted,
     * and those queued or sent whose user message isn't stored.
     */
    pendingInputs: (chatId: ChatId) =>
      sql`SELECT ${inputColumns} FROM chat_inputs AS input
        WHERE input.chat_id = ${chatId} AND (input.state = 'interrupted'
          OR (input.state IN ('queued', 'sent') AND NOT EXISTS (
            SELECT 1 FROM chat_messages AS message
            WHERE message.chat_id = input.chat_id
              AND message.session_id = ${rootSessionId(chatId)}
              AND message.message_id = ${inputMessageId(chatId, "")} || input.input_id)))
        ORDER BY input.ordinal`.pipe(Effect.flatMap(decodePendingInputs), Effect.orDie),
    /** A turn takes every queued input: from now on, a cancel finds them taken. */
    takeInputs: (chatId: ChatId) =>
      sql`UPDATE chat_inputs SET state = 'sent' WHERE chat_id = ${chatId} AND state = 'queued'
        RETURNING ${inputColumns}`.pipe(
        Effect.orDie,
        Effect.flatMap(inputsOf),
        Effect.map((inputs) => inputs.toSorted((a, b) => a.ordinal - b.ordinal)),
      ),
    /** A turn takes one queued input: from now on, a cancel finds it taken; false once withdrawn. */
    takeInput: (chatId: ChatId, inputId: InputId) =>
      sql`UPDATE chat_inputs SET state = 'sent' WHERE chat_id = ${chatId}
        AND input_id = ${inputId} AND state = 'queued' RETURNING input_id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    /** The inputs a turn sends, oldest first: those turns took and haven't committed, and the queued. */
    inputsToSend: (chatId: ChatId) =>
      sql`SELECT ${inputColumns} FROM chat_inputs WHERE chat_id = ${chatId}
        AND state IN ('sent', 'queued') ORDER BY ordinal`.pipe(
        Effect.orDie,
        Effect.flatMap(inputsOf),
      ),
    /**
     * Queues the sent inputs from `ordinal` on again: an execution that has ended never took them
     * in, and the turn that follows leaves them for the next.
     */
    requeueInputsFrom: (chatId: ChatId, ordinal: number) =>
      sql`UPDATE chat_inputs SET state = 'queued' WHERE chat_id = ${chatId} AND state = 'sent'
        AND ordinal >= ${ordinal}`.pipe(Effect.asVoid, Effect.orDie),
    /** Whether an input waits for a turn to send it, or to send it again. */
    hasInputsToSend: (chatId: ChatId) =>
      sql`SELECT 1 AS found FROM chat_inputs WHERE chat_id = ${chatId}
        AND state IN ('queued', 'sent') LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    /** The sent inputs a finished execution holds: its saved disk has them. */
    commitInputs: (chatId: ChatId, inputIds: ReadonlyArray<string>) =>
      sql`UPDATE chat_inputs SET state = 'committed' WHERE chat_id = ${chatId} AND state = 'sent'
        AND ${inJsonList(sql, "input_id", inputIds)}`.pipe(Effect.asVoid, Effect.orDie),
    /** The sent inputs of a turn that was stopped, lost or failed; true when there were any. */
    interruptInputs: (chatId: ChatId) =>
      sql`UPDATE chat_inputs SET state = 'interrupted' WHERE chat_id = ${chatId} AND state = 'sent'
        RETURNING input_id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    /** Removes an input no turn holds, queued or interrupted; false when a turn holds it. */
    withdrawInput: (chatId: ChatId, inputId: InputId) =>
      sql`DELETE FROM chat_inputs WHERE chat_id = ${chatId} AND input_id = ${inputId}
        AND state IN ('queued', 'interrupted') RETURNING input_id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    /** Queues an interrupted input again; false when it isn't interrupted. */
    requeueInput: (chatId: ChatId, inputId: InputId) =>
      sql`UPDATE chat_inputs SET state = 'queued' WHERE chat_id = ${chatId}
        AND input_id = ${inputId} AND state = 'interrupted' RETURNING input_id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    /** The key the chat's disk is stored under, null before its first finished execution. */
    diskId: (chatId: ChatId) =>
      sql<{ readonly diskId: ChatId | null }>`SELECT disk_id AS "diskId" FROM chats
        WHERE id = ${chatId}`.pipe(
        Effect.map(([row]) => row?.diskId ?? null),
        Effect.orDie,
      ),
    setDiskId: (chatId: ChatId, diskId: ChatId) =>
      sql`UPDATE chats SET disk_id = ${diskId} WHERE id = ${chatId}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    /**
     * The runner execution the chat's turn started, by the id the runner holds it under; null
     * while the server needs none.
     */
    runnerExecutionId: (chatId: ChatId) =>
      sql<{ readonly executionId: string | null }>`SELECT runner_execution_id AS "executionId"
        FROM chats WHERE id = ${chatId}`.pipe(
        Effect.map(([row]) => row?.executionId ?? null),
        Effect.orDie,
      ),
    setRunnerExecutionId: (chatId: ChatId, executionId: string | null) =>
      sql`UPDATE chats SET runner_execution_id = ${executionId} WHERE id = ${chatId}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),

    sessions: (chatId: ChatId) =>
      sql`SELECT ${sessionColumns} FROM chat_sessions WHERE chat_id = ${chatId} ORDER BY seq`.pipe(
        Effect.flatMap(decodeSessions),
        Effect.orDie,
      ),
    /** Keeps a session as OpenCode returned it; true when it is new or changed. */
    putSession: (chatId: ChatId, session: SessionRow) =>
      sql<{ readonly sessionId: string }>`INSERT INTO chat_sessions (chat_id, session_id,
          parent_session_id, info_json)
        VALUES (${chatId}, ${session.sessionId}, ${session.parentSessionId}, ${encodeSessionInfo(session.info)})
        ON CONFLICT (chat_id, session_id) DO UPDATE SET info_json = excluded.info_json
          WHERE chat_sessions.info_json IS DISTINCT FROM excluded.info_json
        RETURNING session_id AS "sessionId"`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    /** Ends message activity without changing the native transcript or tool results. */
    settleMessages: (chatId: ChatId) =>
      sql<{ readonly sessionId: string; readonly messageId: string }>`UPDATE chat_messages
        SET is_live = 0 WHERE chat_id = ${chatId} AND is_live = 1
        RETURNING session_id AS "sessionId", message_id AS "messageId"`.pipe(Effect.orDie),
    /**
     * Writes messages OpenCode returned for a session, each new one after the ones it has;
     * `inputsTaken` when one is an input's user message, which takes it out of the pending ones.
     */
    saveMessages: (
      chatId: ChatId,
      sessionId: string,
      messages: ReadonlyArray<SessionMessage.Info>,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const written: Array<string> = [];
            // Only the status: a chat's reports grow with its run, and this runs per runner update.
            const [chat] = yield* sql<{ readonly status: string | null }>`SELECT status FROM chats
              WHERE id = ${chatId} AND deleted_at IS NULL`;
            const isRunning = chat?.status === "running";
            for (const message of messages) {
              const usage = usageOf(message);
              const changed = yield* sql<{ readonly id: string }>`INSERT INTO chat_messages
                  (chat_id, session_id, message_id, ordinal, json, is_live,
                    cost, tokens_input, tokens_output, tokens_reasoning,
                    tokens_cache_read, tokens_cache_write)
                VALUES (${chatId}, ${sessionId}, ${message.id},
                  (SELECT COALESCE(MAX(ordinal) + 1, 0) FROM chat_messages
                    WHERE chat_id = ${chatId} AND session_id = ${sessionId}),
                  ${encodeMessage(message)}, ${isRunning && !isSettled(message) ? 1 : 0},
                  ${usage.cost}, ${usage.input}, ${usage.output}, ${usage.reasoning},
                  ${usage.cacheRead}, ${usage.cacheWrite})
                ON CONFLICT (chat_id, session_id, message_id) DO UPDATE SET
                  json = excluded.json, is_live = excluded.is_live,
                  cost = excluded.cost, tokens_input = excluded.tokens_input,
                  tokens_output = excluded.tokens_output,
                  tokens_reasoning = excluded.tokens_reasoning,
                  tokens_cache_read = excluded.tokens_cache_read,
                  tokens_cache_write = excluded.tokens_cache_write
                  WHERE chat_messages.json IS DISTINCT FROM excluded.json
                RETURNING message_id AS id`;
              if (changed.length > 0) written.push(message.id);
            }
            const inputsTaken = messages.some(
              (message) =>
                message.type === "user" &&
                written.includes(message.id) &&
                isInputMessage(chatId, message.id),
            );
            return { messageIds: written, inputsTaken };
          }),
        )
        .pipe(Effect.orDie),
    message: (chatId: ChatId, sessionId: string, messageId: string) =>
      sql<MessageRow>`SELECT ${messageColumns} FROM chat_messages
        WHERE chat_id = ${chatId} AND session_id = ${sessionId} AND message_id = ${messageId}`.pipe(
        Effect.map(([row]) => row ?? null),
        Effect.orDie,
      ),
    messages: (chatId: ChatId, sessionId: string, messageIds: ReadonlyArray<string>) =>
      sql<MessageRow>`SELECT ${messageColumns} FROM chat_messages
        WHERE chat_id = ${chatId} AND session_id = ${sessionId}
          AND ${inJsonList(sql, "message_id", messageIds)}
        ORDER BY ordinal`.pipe(Effect.orDie),
    page: (chatId: ChatId, sessionId: string, beforeOrdinal: number | null, limit: number) =>
      sql<MessageRow>`SELECT ${messageColumns}
        FROM chat_messages
        WHERE chat_id = ${chatId} AND session_id = ${sessionId}
          ${beforeOrdinal === null ? sql`` : sql`AND ordinal < ${beforeOrdinal}`}
        ORDER BY ordinal DESC LIMIT ${limit + 1}`.pipe(
        Effect.map((rows) => ({ rows: rows.slice(0, limit), earlier: rows.length > limit })),
        Effect.orDie,
      ),

    /** The questions the chat's running VM is waiting on, as OpenCode lists them. */
    questions: (chatId: ChatId) =>
      Effect.sync(() =>
        (questions.get(chatId) ?? []).map((form) => ({
          sessionId: Session.ID.make(form.sessionID),
          form,
        })),
      ),
    /** Keeps the forms the chat's VM lists; whether the questions changed. */
    setQuestions: (chatId: ChatId, forms: ReadonlyArray<Form.Info>) =>
      Effect.sync(() => {
        const changed = formKeys(questions.get(chatId) ?? []) !== formKeys(forms);
        if (forms.length === 0) questions.delete(chatId);
        else questions.set(chatId, forms);
        return changed;
      }),
  };
});

export class ChatRepository extends Context.Service<ChatRepository, Effect.Success<typeof make>>()(
  "t45/chats/ChatRepository",
) {}

export const layer = Layer.effect(ChatRepository, make);
