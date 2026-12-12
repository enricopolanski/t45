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
import { ChatSummary } from "@t45/contracts/resources/Chats";
import { isSettled } from "@t45/contracts/resources/Runner";
import type { Agent } from "@t45/contracts/models/Agent";
import { ReplayPosition } from "@t45/contracts/models/Benchmark";
import { RUN_REPORTS } from "@t45/contracts/models/Collection";
import type { AutomationId, RunQueue } from "@t45/contracts/models/Automation";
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
import * as ExecutionRepository from "./ExecutionRepository.ts";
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
const decodePosition = Schema.decodeUnknownEffect(Schema.UndefinedOr(ReplayPosition));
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
      'trigger', trigger - 'position') || CASE WHEN program_ids IS NULL THEN '{}'::jsonb
        ELSE jsonb_build_object('programIds', program_ids) END AS origin
      FROM chat_origins WHERE ${where}`.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeOrigin(row.origin))),
      Effect.orDie,
    );
  const get = (chatId: ChatId) =>
    select(sql`chat_id = ${chatId}`).pipe(Effect.map((rows) => rows[0] ?? null));
  /** An explicit JSON null is a result too. */
  const returned = (chatId: ChatId) =>
    sql<{ readonly result: string | null }>`SELECT result FROM chat_origins
        WHERE chat_id = ${chatId}`.pipe(
      Effect.map(([row]): Schema.Json | undefined =>
        row?.result == null ? undefined : (JSON.parse(row.result) as Schema.Json),
      ),
      Effect.orDie,
    );
  // A step run remains in progress for joins and benchmarks until its parent consumes its
  // outcome. Acknowledging the event and starting any next phase share a transaction.
  const runStatus = `CASE WHEN (o.trigger ->> 'type') = 'step' AND EXISTS (
    SELECT 1 FROM chat_ends e WHERE e.chat_id = c.id
  ) THEN 'running' ELSE c.status END`;
  const runColumns = sql.literal(`jsonb_build_object('kind', 'automation', 'chatId', o.chat_id,
      'trigger', o.trigger - 'position') AS origin,
    c.title AS "title", c.agent_id AS "agentId", ${runStatus} AS "chatStatus", c.created_at AS "startedAt",
    CASE WHEN ${runStatus} = 'running' THEN NULL ELSE c.updated_at END AS "endedAt",
    (c.reports -> -1) AS "latestReport"`);
  return {
    get,
    insert: (origin: ChatOrigin) =>
      sql`INSERT INTO chat_origins (chat_id, owner_user_id, project_id, step_id, program_ids, trigger)
      VALUES (${origin.chatId}, ${origin.kind === "conversation" ? origin.ownerUserId : null},
        ${origin.kind === "conversation" ? origin.projectId : null},
        ${origin.kind === "conversation" ? origin.stepId : null},
        ${origin.kind === "conversation" && origin.programIds ? JSON.stringify(origin.programIds) : null}::jsonb,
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
        WHERE o.trigger IS NOT NULL AND ${sql.literal(runStatus)} = 'running'
          AND (o.trigger ->> 'ticketId') = ${ticketId}
          AND (o.trigger ->> 'stepId') IS NOT NULL`.pipe(
        Effect.map((rows) => new Set(rows.map((row) => row.stepId))),
        Effect.orDie,
      ),
    runningForStep: (ticketId: string, stepId: string) =>
      sql<{ chatId: ChatId; automationId: AutomationId; callHandle: string | null }>`SELECT
          o.chat_id AS "chatId", o.trigger ->> 'automationId' AS "automationId",
          o.trigger ->> 'callHandle' AS "callHandle"
        FROM chat_origins o JOIN chats c ON c.id=o.chat_id
        WHERE o.trigger ->> 'ticketId' = ${ticketId}
          AND o.trigger ->> 'stepId' = ${stepId}
          AND ${sql.literal(runStatus)} = 'running'
        ORDER BY c.id`.pipe(Effect.orDie),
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
        WHERE o.trigger IS NOT NULL AND (c.status = 'running' OR
          (o.trigger ->> 'hasNextPhase' = 'true' AND EXISTS (SELECT 1 FROM chat_ends e WHERE e.chat_id = c.id)))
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
    latestByReference: (reference: string, automationId?: AutomationId) =>
      sql<{ readonly chatId: ChatId; readonly automationId: AutomationId }>`SELECT
          o.chat_id AS "chatId", (o.trigger ->> 'automationId') AS "automationId"
        FROM chat_origins o JOIN chats c ON c.id = o.chat_id
        WHERE (o.trigger ->> 'reference') = ${reference} AND c.deleted_at IS NULL
          AND (o.trigger ->> 'type') = 'webhook'
          ${automationId === undefined ? sql`` : sql`AND (o.trigger ->> 'automationId') = ${automationId}`}
        ORDER BY c.created_at DESC, c.id DESC LIMIT 1`.pipe(
        Effect.map((rows) => rows[0] ?? null),
        Effect.orDie,
      ),
    /** Keep the initial position beside the trigger, privately. Recording on dispatch sees
     * the committed ticket even for an automation started by entry into a new view. */
    recordPosition: (chatId: ChatId, ticketId: string) =>
      sql`UPDATE chat_origins o SET trigger = o.trigger || jsonb_build_object('position',
          jsonb_build_object('execution', t.execution,
            'stepCount', jsonb_array_length(t.steps::jsonb),
            'active', (SELECT jsonb_object_agg(s ->> 'id', s -> 'status')
              FROM jsonb_array_elements(t.steps::jsonb) AS s
              WHERE s -> 'status' ->> 'type' IN ('working', 'blocked'))))
        FROM tickets t WHERE t.id = ${ticketId} AND o.chat_id = ${chatId}
          AND NOT (o.trigger ? 'position') AND t.status::jsonb ->> 'type' = 'open'`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    replayPosition: (chatId: ChatId) =>
      sql<{ position: unknown }>`SELECT trigger -> 'position' AS position FROM chat_origins
        WHERE chat_id = ${chatId} AND trigger ? 'position'`.pipe(
        Effect.flatMap(([row]) => decodePosition(row?.position)),
        Effect.orDie,
      ),
    /** Keeps the result a run returned, replacing the one it returned before. */
    saveResult: (chatId: ChatId, result: Schema.Json) =>
      sql`UPDATE chat_origins SET result = ${JSON.stringify(result)} WHERE chat_id = ${chatId}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    returned,
    result: (chatId: ChatId) => returned(chatId).pipe(Effect.map((value) => value ?? null)),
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
  Schema.Array(Schema.Struct({ ...ChatSummary.fields, reports: reportsColumn })),
);
const encodeReport = Schema.encodeSync(Schema.fromJsonString(Report));

const MESSAGE_COLUMNS = `session_id AS "sessionId", message_id AS "messageId", ordinal, json, is_live AS "isLive"`;

const SESSION_COLUMNS = `session_id AS "sessionId", parent_session_id AS "parentSessionId",
  info_json AS "info"`;

const INPUT_COLUMNS = `input_id AS "inputId", ordinal, payload_json AS "payload",
  created_at AS "createdAt"`;

const decodeInputs = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...Input.fields, payload: Schema.fromJsonString(InputPayload) })),
);

const inputsOf = (rows: ReadonlyArray<unknown>) => decodeInputs(rows).pipe(Effect.orDie);
const encodePayload = Schema.encodeSync(Schema.fromJsonString(InputPayload));

const decodeSessions = Schema.decodeUnknownEffect(Schema.Array(SessionRow));
const encodeSessionInfo = Schema.encodeSync(Schema.fromJsonString(Session.Info));

const encodeMessage = Schema.encodeSync(Schema.fromJsonString(SessionMessage.Info));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const origins = yield* makeOrigins;
  const executions = yield* ExecutionRepository.make;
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
  /** The chat's inputs whose user message isn't stored: what its next execution sends. */
  const pendingInputs = (chatId: ChatId, savedOnly = false) =>
    sql`SELECT ${inputColumns} FROM chat_inputs AS input
      WHERE input.chat_id = ${chatId} AND NOT EXISTS (
        SELECT 1 FROM chat_messages AS message
        WHERE message.chat_id = input.chat_id
          AND message.session_id = ${rootSessionId(chatId)}
          AND message.message_id = ${inputMessageId(chatId, "")} || input.input_id
          AND (${savedOnly ? 1 : 0} = 0 OR message.committed = 1)
      ) ORDER BY input.ordinal`.pipe(Effect.orDie, Effect.flatMap(inputsOf));

  const get = (chatId: ChatId, lock = false) =>
    sql`SELECT ${chatColumns} FROM chats WHERE id = ${chatId} AND deleted_at IS NULL
      ${lock ? sql`FOR UPDATE` : sql``}`.pipe(
      Effect.flatMap(([row]) => (row === undefined ? Effect.succeed(null) : decodeChat(row))),
      Effect.orDie,
    );

  return {
    get: (chatId: ChatId) => get(chatId),
    getForUpdate: (chatId: ChatId) => get(chatId, true),
    appendReport: (chatId: ChatId, report: Report) =>
      sql`UPDATE chats SET reports = COALESCE(reports, '[]'::jsonb) || jsonb_build_array(${encodeReport(report)}::jsonb)
        WHERE id = ${chatId} AND status = 'running' AND deleted_at IS NULL
        RETURNING id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    origins,
    executions,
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
          a.name AS "agentName", o.project_id AS "projectId", p.name AS "projectName"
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
    /** A post either queues an execution or joins one already in progress. */
    markRunning: (chatId: ChatId, at: string, queue?: RunQueue) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE chats SET status = 'running', updated_at = ${at}
          WHERE id = ${chatId}`;
            return yield* executions.enqueue(chatId, queue);
          }),
        )
        .pipe(Effect.orDie),
    /**
     * Moves a chat whose execution is owed to `status`, and its latest activity to `at` when
     * given; false when nothing changed, as for a chat a stop already ended.
     */
    setStatus: (chatId: ChatId, status: Exclude<ChatStatus, "running"> | null, at: string | null) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql`UPDATE chats SET status = ${status},
            updated_at = COALESCE(${at}, updated_at)
          WHERE id = ${chatId} AND status = 'running'
          RETURNING id`;
            if (rows.length === 0) return false;
            yield* executions.remove(chatId);
            return true;
          }),
        )
        .pipe(Effect.orDie),
    /** All chats waiting for a runner or using one. */
    owed: sql<{ readonly id: ChatId }>`SELECT id FROM chats
        WHERE deleted_at IS NULL AND status = 'running' ORDER BY id`.pipe(
      Effect.map((rows) => rows.map((row) => row.id)),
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
    pendingInputs: (chatId: ChatId) => pendingInputs(chatId),
    executionInputs: (chatId: ChatId) => pendingInputs(chatId, true),
    deleteInput: (chatId: ChatId, inputId: InputId) =>
      sql`DELETE FROM chat_inputs WHERE chat_id = ${chatId} AND input_id = ${inputId}`.pipe(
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
    /** Keeps what a finished execution wrote, as its saved disk has it. */
    commit: (chatId: ChatId) =>
      sql`UPDATE chat_messages SET committed = 1 WHERE chat_id = ${chatId}`.pipe(
        Effect.asVoid,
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
