import { AGENT_PROTOCOL } from "@t45/contracts/models/AgentProgram";
import { Automation, Phase, RunQueue } from "@t45/contracts/models/Automation";
import { automationProgram } from "@t45/contracts/models/AutomationProgram";
import { compile, snapshotAt } from "@t45/contracts/models/Chart";
import { RUN_REPORTS } from "@t45/contracts/models/Collection";
import { Grant } from "@t45/contracts/models/Grant";
import {
  Failure,
  Implementation,
  PROGRAM_FORMAT,
  ProgramProtocol,
} from "@t45/contracts/models/Program";
import { ValueSchema } from "@t45/contracts/models/ValueSchema";
import { generateId } from "@t45/contracts/models/primitives";
import {
  AutomationTrigger,
  linearWorkflow,
  stepNodes,
  Steps,
  stepsOf,
  WorkflowVersion,
} from "@t45/contracts/models/Workflow";
import {
  runSlotOf,
  TicketInput,
  TicketOutcome,
  ticketStateOf,
  WORKFLOW_EFFECTS,
  workflowProgram,
} from "@t45/contracts/models/WorkflowProgram";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Struct from "effect/Struct";

/**
 * The execution runtime. Programs and their immutable versions form one catalog; executions pin a
 * version. An execution's mailbox
 * holds the events its turns apply (timers are events with a due time); a leaf's job row holds its
 * claim on a worker, the hash of the token its work authenticates with, and when it is next
 * available (none while it waits for an event); receipts make commands idempotent per
 * caller; history keeps what each execution emitted and how it ended, read by cursor. The owner
 * row fences the runtime to one writer: every runtime transaction reads its epoch, and a process
 * whose epoch is gone stops writing.
 */
const statements = [
  `CREATE TABLE programs (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('agent', 'automation', 'chart', 'workflow', 'script', 'task')),
    name TEXT NOT NULL,
    head_version INTEGER NOT NULL,
    is_archived SMALLINT NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE program_versions (
    program_id TEXT NOT NULL REFERENCES programs(id),
    version INTEGER NOT NULL CHECK (version >= 1),
    format INTEGER NOT NULL,
    protocol TEXT NOT NULL,
    implementation TEXT NOT NULL,
    effect TEXT NOT NULL CHECK (effect IN ('idempotent', 'non_idempotent')),
    hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (program_id, version)
  )`,
  `CREATE TABLE executions (
    id TEXT PRIMARY KEY NOT NULL,
    program_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    root_id TEXT NOT NULL,
    parent_id TEXT REFERENCES executions(id),
    slot TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'closing', 'done', 'failed', 'stopped')),
    snapshot TEXT,
    children TEXT NOT NULL DEFAULT '{}',
    authority TEXT NOT NULL,
    input TEXT NOT NULL,
    output TEXT,
    failure TEXT,
    turn INTEGER NOT NULL DEFAULT 0,
    format INTEGER NOT NULL DEFAULT ${PROGRAM_FORMAT},
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ended_at TEXT,
    FOREIGN KEY (program_id, version) REFERENCES program_versions(program_id, version),
    CHECK ((parent_id IS NULL) = (slot IS NULL))
  )`,
  `CREATE INDEX executions_parent ON executions(parent_id) WHERE parent_id IS NOT NULL`,
  `CREATE INDEX executions_root ON executions(root_id)`,
  `CREATE INDEX executions_program ON executions(program_id, created_at DESC)`,
  `CREATE INDEX executions_live ON executions(status) WHERE status IN ('running', 'closing')`,
  // The runs a webhook's request started with its reference.
  `CREATE INDEX executions_reference ON executions ((input::jsonb #>> '{trigger,reference}'))
    WHERE (input::jsonb #>> '{trigger,reference}') IS NOT NULL`,
  `CREATE TABLE execution_events (
    id BIGSERIAL PRIMARY KEY,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    event TEXT NOT NULL,
    due_at BIGINT NOT NULL,
    timer_id TEXT,
    sender_execution_id TEXT,
    sender TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    parked_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX execution_events_due ON execution_events(due_at, id) WHERE parked_at IS NULL`,
  `CREATE INDEX execution_events_mailbox ON execution_events(execution_id, id)`,
  `CREATE INDEX execution_events_parked ON execution_events(execution_id) WHERE parked_at IS NOT NULL`,
  `CREATE TABLE execution_jobs (
    execution_id TEXT PRIMARY KEY NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    effect TEXT NOT NULL CHECK (effect IN ('idempotent', 'non_idempotent')),
    queue TEXT,
    queue_limit INTEGER CHECK (queue_limit >= 1),
    available_at BIGINT,
    lease_owner TEXT,
    lease_expires_at BIGINT,
    token_hash TEXT,
    assignee_user_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    uncertain_since TEXT,
    created_at TEXT NOT NULL,
    CHECK ((queue IS NULL) = (queue_limit IS NULL))
  )`,
  `CREATE INDEX execution_jobs_claimable ON execution_jobs(kind, available_at)
    WHERE uncertain_since IS NULL`,
  `CREATE UNIQUE INDEX execution_jobs_token ON execution_jobs(token_hash) WHERE token_hash IS NOT NULL`,
  `CREATE INDEX execution_jobs_queue ON execution_jobs(queue) WHERE queue IS NOT NULL`,
  `CREATE INDEX execution_jobs_assignee ON execution_jobs(assignee_user_id)
    WHERE assignee_user_id IS NOT NULL`,
  `CREATE TABLE execution_receipts (
    caller TEXT NOT NULL,
    command_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    response TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (caller, command_id)
  )`,
  `CREATE TABLE execution_history (
    seq BIGSERIAL PRIMARY KEY,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('started', 'emitted', 'received', 'ended', 'uncertain',
      'reconciled', 'parked', 'refused')),
    name TEXT NOT NULL,
    payload TEXT NOT NULL,
    sender TEXT,
    at TEXT NOT NULL
  )`,
  `CREATE INDEX execution_history_execution ON execution_history(execution_id, seq)`,
  `CREATE TABLE runtime_owner (
    id SMALLINT PRIMARY KEY NOT NULL CHECK (id = 1),
    epoch BIGINT NOT NULL,
    owner TEXT NOT NULL,
    claimed_at TEXT NOT NULL
  )`,
  `INSERT INTO runtime_owner (id, epoch, owner, claimed_at) VALUES (1, 0, '', '')`,
] as const;

/**
 * Each claim of the runtime is announced as it commits on the channel a Node server listens on
 * (the runtime's `CLAIMS_CHANNEL`), so a process it supersedes stops at once. The owner row's
 * trigger sends it, not the claim: Cloudflare's Hyperdrive, which a Durable Object claims through,
 * doesn't support NOTIFY.
 */
const takeoverNotice = [
  `CREATE FUNCTION runtime_owner_claimed_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_notify('t45_runtime_claims', '');
      RETURN NULL;
    END;
    $$`,
  `CREATE TRIGGER runtime_owner_claimed AFTER UPDATE ON runtime_owner
    FOR EACH ROW EXECUTE FUNCTION runtime_owner_claimed_fn()`,
];

const encodeProtocol = Schema.encodeSync(Schema.fromJsonString(ProgramProtocol));
const encodeImplementation = Schema.encodeSync(Schema.fromJsonString(Implementation));
const isValueSchema = Schema.is(ValueSchema);
const encodeValueSchema = Schema.encodeSync(Schema.fromJsonString(ValueSchema));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeAutomations = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      ...Struct.pick(Automation.fields, ["title", "prompt", "agentId", "stepContext"]),
      nextPhases: Schema.NullOr(Schema.fromJsonString(Schema.Array(Phase))),
      resultSchema: Schema.NullOr(Schema.fromJsonString(Schema.Json)),
      runQueue: Schema.NullOr(Schema.fromJsonString(RunQueue)),
      isArchived: Schema.Int,
      createdAt: Schema.String,
      updatedAt: Schema.String,
    }),
  ),
);

const ISO_NOW = `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const INTERRUPTED =
  "Interrupted: the server was upgraded during the run, and it may have acted. Check its effects before running it again.";

/**
 * Every agent becomes a program whose first version pins its setup, with its skills' and imported
 * capabilities' content and the ids of T45's own capabilities, which each turn reads from the
 * release it runs on; every chat becomes the execution whose projection it is, under the chat's
 * id. Nothing runs on across the upgrade: a chat still running is interrupted, as a restart did,
 * because the stored rows can't tell a run that waited for its turn from one that acted, and a
 * conversation waits for its next message. An agent's or webhook's run that already returned its
 * result completes.
 */
const carryOver = (protocol: string) => [
  `ALTER TABLE capabilities ADD COLUMN is_built_in SMALLINT NOT NULL DEFAULT 0
    CHECK (is_built_in IN (0, 1))`,
  // The capabilities T45 shipped until now; applying a release's built-ins marks its own.
  `UPDATE capabilities SET is_built_in = 1 WHERE id IN ('automation-running', 'benchmarking',
    'collections', 'document-extraction', 'document-reading', 'excel-workbook', 'extraction-saving',
    'progress-reporting', 'project-operations', 'run-reporting', 'step-completion',
    'step-operations', 'step-scripts', 'web-browser', 'workflow-drafting')`,
  `INSERT INTO programs (id, kind, name, head_version, is_archived, created_at, updated_at)
    SELECT id, 'agent', name, 1, CASE WHEN status = 'archived' THEN 1 ELSE 0 END, created_at, updated_at
    FROM agents`,
  `INSERT INTO program_versions (program_id, version, format, protocol, implementation, effect, hash, created_at)
    SELECT a.id, 1, ${PROGRAM_FORMAT}, '${protocol.replaceAll("'", "''")}', implementation.json::text,
      'non_idempotent', md5(jsonb_build_object('format', ${PROGRAM_FORMAT},
        'protocol', '${protocol.replaceAll("'", "''")}'::jsonb, 'implementation', implementation.json,
        'effect', 'non_idempotent')::text), a.updated_at
    FROM agents a CROSS JOIN LATERAL (SELECT jsonb_build_object('kind', 'agent', 'agentId', a.id,
      'definition', jsonb_build_object(
        'instructions', a.instructions, 'model', a.model, 'fallbackModel', a.fallback_model,
        'lastResortModel', a.last_resort_model, 'files', a.files::jsonb,
        'skills', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', s.name,
            'description', s.description, 'content', s.content, 'files', s.files::jsonb)
            ORDER BY s.name COLLATE "C")
          FROM agent_skills x JOIN skills s ON s.id = x.skill_id WHERE x.agent_id = a.id), '[]'::jsonb),
        'builtInCapabilityIds', COALESCE((SELECT jsonb_agg(c.id ORDER BY c.id COLLATE "C")
          FROM agent_capabilities x JOIN capabilities c ON c.id = x.capability_id
          WHERE x.agent_id = a.id AND c.is_built_in = 1), '[]'::jsonb),
        'importedCapabilities', COALESCE((SELECT jsonb_agg(c.definition::jsonb ORDER BY c.id COLLATE "C")
          FROM agent_capabilities x JOIN capabilities c ON c.id = x.capability_id
          WHERE x.agent_id = a.id AND c.is_built_in = 0), '[]'::jsonb),
        'permissions', jsonb_build_object('network', a.network),
        'hasSummarizer', a.has_summarizer = 1, 'isContainerless', a.is_containerless = 1)) AS json
    ) implementation`,
  // A run whose worker was lost waits, uncertain, for someone to settle it.
  `ALTER TABLE chats DROP CONSTRAINT chats_status_check,
    ADD CONSTRAINT chats_status_check CHECK (status IN ('running', 'failed', 'interrupted', 'uncertain'))`,
  `UPDATE chats c SET status = NULL FROM chat_origins o
    WHERE o.chat_id = c.id AND c.status = 'running' AND o.result IS NOT NULL
      AND o.trigger->>'type' IN ('agent', 'webhook')`,
  `UPDATE chats SET status = 'interrupted', updated_at = ${ISO_NOW},
      reports = COALESCE(reports, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
        'message', '${INTERRUPTED}', 'at', ${ISO_NOW}))
    WHERE status = 'running'`,
  // A chat that stops settles its messages, as a run's end does.
  `UPDATE chat_messages SET is_live = 0 WHERE is_live = 1`,
  // Only an agent's or webhook's run was told its automation's result schema.
  `INSERT INTO executions (id, program_id, version, root_id, status, children, authority, input,
      output, failure, created_at, updated_at, ended_at)
    SELECT c.id, c.agent_id, 1, c.id, run.status, '{}',
      jsonb_build_object(
        'chain', CASE
          WHEN o.owner_user_id IS NOT NULL
            THEN jsonb_build_array(jsonb_build_object('kind', 'user', 'id', o.owner_user_id), program.principal)
          ELSE jsonb_build_array(program.principal) END,
        'scope', CASE WHEN o.project_id IS NULL THEN '{}'::jsonb
          ELSE jsonb_build_object('projectId', o.project_id) END)::text,
      jsonb_build_object('title', c.title, 'message', NULL, 'uploader', NULL,
        'resultSchema', CASE WHEN o.trigger->>'type' IN ('agent', 'webhook') THEN a.result_schema::jsonb END,
        'queue', a.run_queue::jsonb,
        'origin', CASE WHEN o.owner_user_id IS NOT NULL
          THEN jsonb_build_object('kind', 'conversation', 'ownerUserId', o.owner_user_id,
            'projectId', o.project_id, 'stepId', o.step_id)
          ELSE jsonb_build_object('kind', 'automation', 'trigger', o.trigger) END)::text,
      CASE WHEN run.status = 'done' THEN jsonb_build_object('answer', NULL,
        'report', (SELECT r.field_values::jsonb ->> '${RUN_REPORTS.contentFieldId}' FROM collection_records r
          WHERE r.collection_id = '${RUN_REPORTS.collectionId}' AND r.key = c.id),
        'result', COALESCE(o.result, 'null')::jsonb)::text END,
      CASE WHEN run.status = 'failed' THEN jsonb_build_object('reason', 'failed',
        'message', COALESCE(c.reports->-1->>'message', 'The run failed.'))::text END,
      c.created_at, c.updated_at, CASE WHEN run.status <> 'running' THEN c.updated_at END
    FROM chats c JOIN chat_origins o ON o.chat_id = c.id
    LEFT JOIN automations a ON a.id = o.trigger->>'automationId'
    CROSS JOIN LATERAL (SELECT jsonb_build_object('kind', 'program', 'id', c.agent_id, 'version', 1)
      AS principal) program
    CROSS JOIN LATERAL (SELECT CASE
        WHEN o.owner_user_id IS NOT NULL THEN CASE WHEN c.deleted_at IS NULL THEN 'running' ELSE 'stopped' END
        WHEN c.status IS NULL THEN 'done'
        WHEN c.status = 'failed' THEN 'failed'
        ELSE 'stopped' END AS status) run`,
  // Only conversations still run, each waiting for its next message.
  `INSERT INTO execution_jobs (execution_id, kind, effect, created_at)
    SELECT id, 'agent', 'non_idempotent', created_at FROM executions WHERE status = 'running'`,
];

/** A saved result schema without the patterns T45 now refuses: before, it never applied them. */
const withoutRefusedPatterns = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) return value.map(withoutRefusedPatterns);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, nested]) =>
      key === "pattern" &&
      typeof nested === "string" &&
      !isValueSchema({ type: "string", pattern: nested })
        ? []
        : [[key, withoutRefusedPatterns(nested)]],
    ),
  );
};

/**
 * Every automation becomes a program whose first version is its chart, hashed as saving it
 * hashes, so saving it unchanged publishes nothing new. All of them in a few statements, however
 * many there are.
 */
const publishAutomations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const automations = decodeAutomations(
    yield* sql`SELECT id, title, prompt, step_context AS "stepContext", agent_id AS "agentId",
        next_phases AS "nextPhases", result_schema AS "resultSchema", run_queue AS "runQueue",
        is_archived AS "isArchived", created_at AS "createdAt", updated_at AS "updatedAt"
      FROM automations`,
  );
  const rows = encodeJson(
    automations.map(({ nextPhases, resultSchema: saved, runQueue, ...automation }) => {
      const kept = saved === null ? null : withoutRefusedPatterns(saved);
      const resultSchema = isValueSchema(kept) ? kept : null;
      // Each phase runs its agent's first version, which `carryOver` publishes.
      const { protocol, implementation } = automationProgram(
        {
          ...automation,
          ...(nextPhases === null ? {} : { nextPhases }),
          ...(resultSchema === null ? {} : { resultSchema }),
          ...(runQueue === null ? {} : { runQueue }),
        },
        () => 1,
      );
      return {
        id: automation.id,
        name: automation.title,
        is_archived: automation.isArchived,
        created_at: automation.createdAt,
        updated_at: automation.updatedAt,
        result_schema: resultSchema === null ? null : encodeValueSchema(resultSchema),
        protocol: encodeProtocol(protocol),
        implementation: encodeImplementation(implementation),
      };
    }),
  );
  yield* sql`UPDATE automations a SET result_schema = r.result_schema
    FROM jsonb_to_recordset(${rows}::jsonb) AS r(id text, result_schema text) WHERE a.id = r.id`;
  yield* sql`INSERT INTO programs (id, kind, name, head_version, is_archived, created_at, updated_at)
    SELECT r.id, 'automation', r.name, 1, r.is_archived, r.created_at, r.updated_at
    FROM jsonb_to_recordset(${rows}::jsonb)
      AS r(id text, name text, is_archived smallint, created_at text, updated_at text)`;
  yield* sql`INSERT INTO program_versions (program_id, version, format, protocol, implementation,
      effect, hash, created_at)
    SELECT r.id, 1, ${PROGRAM_FORMAT}::integer, r.protocol, r.implementation, 'non_idempotent',
      md5(jsonb_build_object('format', ${PROGRAM_FORMAT}::integer, 'protocol', r.protocol::jsonb,
        'implementation', r.implementation::jsonb, 'effect', 'non_idempotent'::text)::text),
      r.updated_at
    FROM jsonb_to_recordset(${rows}::jsonb)
      AS r(id text, protocol text, implementation text, updated_at text)`;
});

const ProjectTrigger = Schema.Struct({
  stepId: Schema.String,
  automationId: Schema.String,
  trigger: AutomationTrigger,
});
const decodeTriggers = Schema.decodeUnknownSync(Schema.Array(ProjectTrigger));
const decodeLegacySteps = Schema.decodeUnknownSync(Steps);
const encodeDefinition = Schema.encodeSync(
  Schema.Struct(Struct.pick(WorkflowVersion.fields, ["chart", "events", "views"])),
);
const Recorded = Schema.StructWithRest(
  Schema.Struct({
    version: Schema.Record(Schema.String, Schema.Unknown),
    project: Schema.Record(Schema.String, Schema.Unknown),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const RecordedState = Schema.StructWithRest(
  Schema.Struct({ workflow: Schema.optionalKey(Recorded) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const RecordedCase = Schema.StructWithRest(
  Schema.Struct({ state: Schema.optionalKey(RecordedState) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const decodeRecordedTask = Schema.decodeUnknownSync(
  Schema.StructWithRest(Schema.Struct({ cases: Schema.Array(RecordedCase) }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** Steps as they were, as the chart of steps that follow one another, with what starts their automations. */
const chartOf = (steps: unknown, triggers: ReadonlyArray<typeof ProjectTrigger.Type>) => {
  const definition = linearWorkflow(decodeLegacySteps(steps));
  return encodeDefinition({
    ...definition,
    views: definition.views.map((view) => {
      const own = triggers.filter(
        ({ stepId, automationId }) =>
          stepId === view.id && view.automationIds.some((id) => id === automationId),
      );
      return own.length === 0
        ? view
        : {
            ...view,
            automationTriggers: Object.fromEntries(
              own.map(({ automationId, trigger }) => [automationId, trigger]),
            ),
          };
    }),
  });
};

/**
 * A workflow version is the chart its tickets run and the views its states show: each from before
 * becomes the chart of its steps one after another. What starts a step's automations was each
 * project's own and is now the workflow's: projects of one workflow that started them differently
 * each go on with a copy of it, with the versions and tickets they have.
 */
const chartWorkflows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* sql<{
    readonly id: string;
    readonly name: string;
    readonly workflowId: string;
    readonly triggers: string;
  }>`SELECT id, name, workflow_id AS "workflowId", automation_triggers AS triggers
    FROM projects ORDER BY is_archived, id`;
  const triggersOf = new Map<string, ReadonlyArray<typeof ProjectTrigger.Type>>();
  const ownWorkflow = new Map<string, string>();
  for (const project of projects) {
    const triggers = decodeTriggers(parseJson(project.triggers)).filter(
      ({ trigger }) => trigger !== "on_demand",
    );
    const key = encodeJson([
      project.workflowId,
      triggers.map((each) => [each.stepId, each.automationId, each.trigger].join(" ")).toSorted(),
    ]);
    let workflowId = ownWorkflow.get(key);
    if (workflowId === undefined) {
      workflowId = triggersOf.has(project.workflowId) ? generateId() : project.workflowId;
      ownWorkflow.set(key, workflowId);
      triggersOf.set(workflowId, triggers);
      if (workflowId !== project.workflowId) {
        yield* sql`INSERT INTO workflows (id, name, creator_user_id, editor_user_ids, is_archived)
          SELECT ${workflowId}, name || ' (' || ${project.name}::text || ')', creator_user_id,
            editor_user_ids, is_archived
          FROM workflows WHERE id = ${project.workflowId}`;
        yield* sql`INSERT INTO workflow_versions (id, workflow_id, number, revision, is_frozen, steps)
          SELECT md5(${workflowId}::text || id), ${workflowId}, number, revision, is_frozen, steps
          FROM workflow_versions WHERE workflow_id = ${project.workflowId}`;
      }
    }
    if (workflowId === project.workflowId) continue;
    yield* sql`UPDATE projects SET workflow_id = ${workflowId},
        workflow_version_id = md5(${workflowId}::text || workflow_version_id)
      WHERE id = ${project.id}`;
    yield* sql`UPDATE tickets SET workflow_version_id = md5(${workflowId}::text || workflow_version_id)
      WHERE project_id = ${project.id}`;
  }
  const versions = yield* sql<{
    readonly id: string;
    readonly workflowId: string;
    readonly steps: string;
  }>`SELECT id, workflow_id AS "workflowId", steps FROM workflow_versions`;
  const rows = versions.map(({ id, workflowId, steps }) => {
    const { chart, events, views } = chartOf(parseJson(steps), triggersOf.get(workflowId) ?? []);
    return { id, chart: encodeJson(chart), events: encodeJson(events), views: encodeJson(views) };
  });
  yield* sql`ALTER TABLE workflow_versions ADD COLUMN chart TEXT, ADD COLUMN events TEXT,
    ADD COLUMN views TEXT`;
  yield* sql`UPDATE workflow_versions v SET chart = r.chart, events = r.events, views = r.views
    FROM jsonb_to_recordset(${encodeJson(rows)}::jsonb)
      AS r(id text, chart text, events text, views text) WHERE r.id = v.id`;
  yield* sql`ALTER TABLE workflow_versions ALTER COLUMN chart SET NOT NULL,
    ALTER COLUMN events SET NOT NULL, ALTER COLUMN views SET NOT NULL, DROP COLUMN steps`;
  yield* sql`ALTER TABLE projects DROP COLUMN automation_triggers`;
  // A benchmark case recorded on a step holds its workflow version and project as they were.
  for (const { id } of yield* sql<{ readonly id: string }>`SELECT id FROM benchmark_tasks
      WHERE jsonb_path_exists(definition::jsonb, '$.cases[*].state.workflow')`) {
    const [task] = yield* sql<{ readonly definition: string }>`SELECT definition
      FROM benchmark_tasks WHERE id = ${id}`;
    const definition = decodeRecordedTask(parseJson(task!.definition));
    const cases = definition.cases.map((example) => {
      const recorded = example.state?.workflow;
      if (recorded === undefined) return example;
      const { steps, ...version } = recorded.version;
      const triggers = decodeTriggers(recorded.project["automationTriggers"] ?? []);
      return {
        ...example,
        state: {
          ...example.state,
          workflow: { ...recorded, version: { ...version, ...chartOf(steps, triggers) } },
        },
      };
    });
    yield* sql`UPDATE benchmark_tasks SET definition = ${encodeJson({ ...definition, cases })}
      WHERE id = ${id}`;
  }
});

const decodeVersions = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      workflowId: Schema.String,
      workflowName: Schema.String,
      chart: Schema.fromJsonString(WorkflowVersion.fields.chart),
      events: Schema.fromJsonString(WorkflowVersion.fields.events),
      views: Schema.fromJsonString(WorkflowVersion.fields.views),
    }),
  ),
);
const decodeTickets = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      projectId: Schema.String,
      title: Schema.String,
      description: Schema.String,
      status: Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
      creatorUserId: Schema.NullOr(Schema.String),
      steps: Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            stepDefinitionId: Schema.String,
            status: Schema.Struct({ type: Schema.String }),
          }),
        ),
      ),
      createdAt: Schema.String,
    }),
  ),
);
const encodeTicketInput = Schema.encodeSync(Schema.fromJsonString(TicketInput));
const encodeGrant = Schema.encodeSync(Schema.fromJsonString(Grant));
const encodeOutcome = Schema.encodeSync(Schema.fromJsonString(TicketOutcome));
const encodeFailure = Schema.encodeSync(Schema.fromJsonString(Failure));
const toJsonInput = Schema.encodeSync(Schema.toCodecJson(TicketInput));
const UNPLACED = "The ticket's steps don't match its workflow version, so it couldn't carry over.";

/**
 * Every ticket becomes an execution of its workflow's program under its own id, pinning the
 * version its workflow version's chart publishes, hashed as publishing it hashes: versions with the
 * same chart share one. An open ticket runs on from where its steps stand, and a closed one ended
 * with its outcome. Each version's chart is compiled once and its tickets go in one statement,
 * however many there are.
 */
const carryTickets = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const versions = decodeVersions(
    yield* sql`SELECT v.id, w.id AS "workflowId", w.name AS "workflowName",
        v.chart, v.events, v.views
      FROM workflow_versions v JOIN workflows w ON w.id = v.workflow_id
      WHERE EXISTS (SELECT 1 FROM tickets t WHERE t.workflow_version_id = v.id)
      ORDER BY w.id, v.number`,
  );
  const published = new Map<string, number>();
  const programs = new Map<string, { id: string; name: string; head_version: number }>();
  const programVersions: Array<{
    program_id: string;
    version: number;
    protocol: string;
    implementation: string;
  }> = [];
  const charts = versions.map((version) => {
    const { protocol, implementation } = workflowProgram(version);
    const protocolText = encodeProtocol(protocol);
    const implementationText = encodeImplementation(implementation);
    const key = encodeJson([version.workflowId, protocolText, implementationText]);
    let number = published.get(key);
    if (number === undefined) {
      number = (programs.get(version.workflowId)?.head_version ?? 0) + 1;
      published.set(key, number);
      programs.set(version.workflowId, {
        id: version.workflowId,
        name: version.workflowName,
        head_version: number,
      });
      programVersions.push({
        program_id: version.workflowId,
        version: number,
        protocol: protocolText,
        implementation: implementationText,
      });
    }
    return { version, number, chart: implementation.chart };
  });
  yield* sql`INSERT INTO programs (id, kind, name, head_version, created_at, updated_at)
    SELECT r.id, 'workflow', r.name, r.head_version, ${now}, ${now}
    FROM jsonb_to_recordset(${encodeJson([...programs.values()])}::jsonb)
      AS r(id text, name text, head_version integer)`;
  yield* sql`INSERT INTO program_versions (program_id, version, format, protocol, implementation,
      effect, hash, created_at)
    SELECT r.program_id, r.version, ${PROGRAM_FORMAT}::integer, r.protocol, r.implementation,
      'idempotent', md5(jsonb_build_object('format', ${PROGRAM_FORMAT}::integer,
        'protocol', r.protocol::jsonb, 'implementation', r.implementation::jsonb,
        'effect', 'idempotent'::text)::text), ${now}
    FROM jsonb_to_recordset(${encodeJson(programVersions)}::jsonb)
      AS r(program_id text, version integer, protocol text, implementation text)`;
  for (const { version, number, chart } of charts) {
    const machine = compile(chart, { effects: WORKFLOW_EFFECTS });
    const tickets = decodeTickets(
      yield* sql`SELECT id, project_id AS "projectId", title, description, status,
          creator_user_id AS "creatorUserId", steps, created_at AS "createdAt"
        FROM tickets WHERE workflow_version_id = ${version.id}`,
    );
    const rows = tickets.map((ticket) => {
      const input: TicketInput = {
        workflowVersionId: version.id,
        title: ticket.title,
        description: ticket.description,
        creatorUserId: ticket.creatorUserId,
        values: {},
        command: "workflows.startTicket",
      };
      const outcome =
        ticket.status.type === "done" || ticket.status.type === "cancelled"
          ? ticket.status.type
          : null;
      const value = outcome === null ? ticketStateOf(version, ticket) : null;
      const status = outcome !== null ? "done" : value === null ? "failed" : "running";
      return {
        id: ticket.id,
        status,
        snapshot:
          value === null ? null : encodeJson(snapshotAt(machine, chart, value, toJsonInput(input))),
        authority: encodeGrant({
          chain: [
            { kind: "project", id: ticket.projectId },
            { kind: "program", id: version.workflowId, version: number },
          ],
          scope: { projectId: ticket.projectId, ticketId: ticket.id },
        }),
        input: encodeTicketInput(input),
        output: outcome === null ? null : encodeOutcome({ outcome }),
        failure:
          status === "failed" ? encodeFailure({ reason: "failed", message: UNPLACED }) : null,
        created_at: ticket.createdAt,
      };
    });
    yield* sql`INSERT INTO executions (id, program_id, version, root_id, status, snapshot, children,
        authority, input, output, failure, created_at, updated_at, ended_at)
      SELECT r.id, ${version.workflowId}, ${number}::integer, r.id, r.status, r.snapshot, '{}',
        r.authority, r.input, r.output, r.failure, r.created_at, ${now},
        CASE WHEN r.status = 'running' THEN NULL ELSE ${now} END
      FROM jsonb_to_recordset(${encodeJson(rows)}::jsonb) AS r(id text, status text,
        snapshot text, authority text, input text, output text, failure text, created_at text)`;
  }
  const slots = versions.flatMap((version) =>
    stepNodes(stepsOf(version)).flatMap(({ step }) =>
      step.automationIds.flatMap((automationId) => {
        const slot = runSlotOf(stepsOf(version), step.id, automationId, false);
        return slot === null
          ? []
          : [
              {
                version_id: version.id,
                step_definition_id: step.id,
                automation_id: automationId,
                slot,
              },
            ];
      }),
    ),
  );
  return slots;
});

/**
 * Every automation run becomes an execution of its automation, as the runtime starts one: its
 * phases' chats are its agent children, and it ended as its last phase ended. A run on a step is
 * its ticket's child in the slot the chart gives that automation's runs, so what the ticket
 * decides next, such as whether every entry automation finished, sees the runs from before; a run
 * an agent started is the child of the run or conversation whose agent started it, within its
 * scope; any other run is a root. A later phase joins the latest run of its automation on its
 * step, as run pages numbered them before.
 */
const carryRuns = (slots: Effect.Success<typeof carryTickets>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`WITH numbered AS (
        SELECT o.chat_id, c.created_at, k.run_key,
          count(*) FILTER (WHERE o.trigger->>'phase' IS NULL)
            OVER (PARTITION BY k.run_key ORDER BY c.created_at, c.id) AS opened
        FROM chat_origins o JOIN chats c ON c.id = o.chat_id
        CROSS JOIN LATERAL (SELECT CASE WHEN o.trigger->>'type' = 'step'
            THEN (o.trigger->>'stepId') || ' ' || (o.trigger->>'automationId') ELSE o.chat_id END
          AS run_key) k
        WHERE o.trigger IS NOT NULL),
      phases AS (
        SELECT chat_id, first_value(chat_id) OVER run AS first_id,
          md5('run:' || first_value(chat_id) OVER run)::uuid::text AS run_id
        FROM numbered WINDOW run AS (PARTITION BY run_key, opened ORDER BY created_at, chat_id)),
      runs AS (
        INSERT INTO executions (id, program_id, version, root_id, parent_id, slot, status, children,
            authority, input, output, failure, created_at, updated_at, ended_at)
          SELECT DISTINCT ON (p.run_id) p.run_id, o.trigger->>'automationId', 1,
            COALESCE(place.ticket_id, p.run_id), place.ticket_id, place.slot, tail.status, '{}',
            jsonb_build_object(
              'chain', COALESCE(place.chain, '[]'::jsonb) || CASE
                  WHEN starter.id IS NOT NULL
                    THEN jsonb_build_array(jsonb_build_object('kind', 'user', 'id', starter.id))
                  ELSE '[]'::jsonb END
                || jsonb_build_array(jsonb_build_object('kind', 'program',
                  'id', o.trigger->>'automationId', 'version', 1)),
              'scope', CASE WHEN ticket.id IS NULL THEN '{}'::jsonb
                ELSE jsonb_build_object('projectId', ticket.project_id, 'ticketId', ticket.id,
                  'stepId', o.trigger->>'stepId') END)::text,
            jsonb_build_object('title', head.title, 'trigger', o.trigger - 'phase', 'text', NULL,
              'request', NULL)::text,
            (tail.output::jsonb || '{"skipped": null}'::jsonb)::text, tail.failure,
            head.created_at, tail.updated_at, tail.ended_at
          FROM phases p
          JOIN executions tail ON tail.id = p.chat_id
          JOIN chats head ON head.id = p.first_id
          JOIN chat_origins o ON o.chat_id = p.first_id
          LEFT JOIN users starter ON starter.id = o.trigger->>'startedByActorId'
          LEFT JOIN tickets ticket ON ticket.id = o.trigger->>'ticketId'
          LEFT JOIN (SELECT s.step_id, r.automation_id, r.slot, t.id AS ticket_id,
                t.authority::jsonb -> 'chain' AS chain
              FROM ticket_steps s JOIN tickets tk ON tk.id = s.ticket_id
              JOIN executions t ON t.id = tk.id
              JOIN jsonb_to_recordset(${encodeJson(slots)}::jsonb)
                AS r(version_id text, step_definition_id text, automation_id text, slot text)
                ON r.version_id = tk.workflow_version_id AND r.step_definition_id = s.step_definition_id
            ) place ON place.step_id = o.trigger->>'stepId'
              AND place.automation_id = o.trigger->>'automationId'
          ORDER BY p.run_id, tail.created_at DESC, tail.id DESC
          RETURNING id, root_id, authority)
      UPDATE executions l SET parent_id = r.id, root_id = r.root_id,
          slot = 'phase' || COALESCE(o.trigger->>'phase', '1'),
          authority = jsonb_set(r.authority::jsonb, '{chain}', (r.authority::jsonb -> 'chain')
            || jsonb_build_array(jsonb_build_object('kind', 'program', 'id', l.program_id,
              'version', 1)))::text
        FROM phases p JOIN runs r ON r.id = p.run_id JOIN chat_origins o ON o.chat_id = p.chat_id
        WHERE l.id = p.chat_id`;
    yield* sql`WITH RECURSIVE started(id, chain, scope, root_id) AS (
        SELECT e.id, e.authority::jsonb -> 'chain', e.authority::jsonb -> 'scope', e.root_id
        FROM executions e JOIN chat_origins o ON o.chat_id = e.id
        WHERE o.trigger->>'type' IS DISTINCT FROM 'agent'
      UNION ALL
        SELECT leaf.id, s.chain || jsonb_build_array(
            jsonb_build_object('kind', 'program', 'id', o.trigger->>'automationId', 'version', 1),
            jsonb_build_object('kind', 'program', 'id', leaf.program_id, 'version', 1)),
          s.scope, s.root_id
        FROM started s
        JOIN chat_origins o ON o.trigger->>'parentChatId' = s.id AND o.trigger->>'type' = 'agent'
        JOIN executions leaf ON leaf.id = o.chat_id)
      UPDATE executions e SET
          parent_id = CASE WHEN e.id = leaf.parent_id THEN starter.id ELSE e.parent_id END,
          slot = CASE WHEN e.id = leaf.parent_id THEN 'run-' || e.id ELSE e.slot END,
          root_id = starter.root_id,
          authority = jsonb_build_object('chain', CASE WHEN e.id = leaf.parent_id
              THEN starter.chain || jsonb_build_array(jsonb_build_object('kind', 'program',
                'id', o.trigger->>'automationId', 'version', 1))
              ELSE s.chain END,
            'scope', starter.scope)::text
        FROM started s
        JOIN chat_origins o ON o.chat_id = s.id AND o.trigger->>'type' = 'agent'
        JOIN started starter ON starter.id = o.trigger->>'parentChatId'
        JOIN executions leaf ON leaf.id = s.id
        WHERE e.id IN (leaf.id, leaf.parent_id)`;
  });

/**
 * A benchmark run records the admin who started it and the one who last resumed it, whom its
 * attempts act for; a run an admin stops ends stopped. Runs from before name no one.
 */
const benchmarkRuns = `ALTER TABLE benchmark_runs ADD COLUMN started_by TEXT,
  ADD COLUMN resumed_by TEXT,
  DROP CONSTRAINT benchmark_runs_status_check,
  ADD CONSTRAINT benchmark_runs_status_check
    CHECK (status IN ('running', 'completed', 'interrupted', 'stopped'))`;

/**
 * Each chat input says where it stands, so a turn that was stopped or lost never sends its inputs
 * again by itself: one whose user message a finished execution committed is committed, any other
 * interrupted, since what took it may have acted. A chat points to the disk its last finished
 * execution left, kept under the chat's id until now. A conversation held on a step works on that
 * step of its ticket, as its grant's scope now says, and so does what its agent starts.
 */
const turnInputs = [
  `ALTER TABLE chat_inputs ADD COLUMN state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'sent', 'committed', 'interrupted'))`,
  `UPDATE chat_inputs i SET state = CASE WHEN EXISTS (SELECT 1 FROM chat_messages m
      WHERE m.chat_id = i.chat_id AND m.session_id = 'ses_t45_' || i.chat_id
        AND m.message_id = 'msg_t45_' || i.chat_id || '_' || i.input_id AND m.committed = 1)
    THEN 'committed' ELSE 'interrupted' END`,
  `ALTER TABLE chats ADD COLUMN disk_id TEXT`,
  `UPDATE chats SET disk_id = id`,
  `UPDATE executions e SET authority = jsonb_set(e.authority::jsonb, '{scope}',
      jsonb_build_object('projectId', o.project_id, 'ticketId', s.ticket_id, 'stepId', o.step_id))::text
    FROM chat_origins o JOIN ticket_steps s ON s.step_id = o.step_id
    WHERE o.chat_id = e.id AND o.owner_user_id IS NOT NULL AND o.project_id IS NOT NULL`,
];

/**
 * A chat names the runner execution its turn started, so a later claim follows that one and a
 * release stops no other. Chats from before name none: no turn of theirs goes on.
 */
const runnerExecution = `ALTER TABLE chats ADD COLUMN runner_execution_id TEXT`;

/**
 * An upload made with an agent run's token records that run, which alone may claim it. Uploads from
 * before record none, like a person's.
 */
const uploads = [`ALTER TABLE attachments ADD COLUMN execution_id TEXT`];

/**
 * An automation its schedule or webhook runs acts as itself, with a role and a place on
 * collections' lists like an agent's. Until now such a run reached what its agents did, so one set
 * up before gets its agents' role and places and goes on reaching the same.
 */
const automationAgents = `SELECT m.id AS automation_id, a.id, a.role FROM automations m JOIN agents a
    ON a.id = m.agent_id OR a.id IN (
      SELECT phase ->> 'agentId' FROM jsonb_array_elements(COALESCE(m.next_phases, '[]')::jsonb) phase)
  WHERE m.schedule IS NOT NULL`;
const automationAccess = [
  `ALTER TABLE automations ADD COLUMN role TEXT NOT NULL DEFAULT 'member'
    CHECK (role IN ('admin', 'member'))`,
  `UPDATE automations SET role = 'admin'
    WHERE id IN (SELECT automation_id FROM (${automationAgents}) a WHERE a.role = 'admin')`,
  `UPDATE collections c SET member_user_ids = (c.member_user_ids::jsonb || listed.ids)::text
    FROM (SELECT l.id, jsonb_agg(DISTINCT a.automation_id) AS ids
      FROM collections l JOIN (${automationAgents}) a ON l.member_user_ids::jsonb ? a.id
      GROUP BY l.id) listed
    WHERE listed.id = c.id`,
];

/**
 * The version of the deployment's built-ins a Cloudflare instance last applied, kept with the data
 * they changed: a database restored from an older backup lacks them and gets them again. A Node
 * server applies its file at every start and keeps no version.
 */
const appliedBuiltIns = `CREATE TABLE applied_built_ins (
    id SMALLINT PRIMARY KEY NOT NULL CHECK (id = 1),
    version TEXT NOT NULL
  )`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of [...statements, ...takeoverNotice, ...automationAccess, appliedBuiltIns])
    yield* sql.unsafe(statement);
  // Runs carried over take their automation's result schema as publishing it leaves it.
  yield* publishAutomations;
  for (const statement of [
    ...carryOver(encodeProtocol(AGENT_PROTOCOL)),
    benchmarkRuns,
    ...turnInputs,
    runnerExecution,
    ...uploads,
  ]) {
    yield* sql.unsafe(statement);
  }
  yield* chartWorkflows;
  yield* carryRuns(yield* carryTickets);
});
