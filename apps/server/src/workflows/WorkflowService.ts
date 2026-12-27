import {
  type Automation,
  AutomationId,
  formatHandoff,
  type Handoff,
} from "@t45/contracts/models/Automation";
import { type ChartAutomation, ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import { isRunOver, Refused as ChartRunRefused } from "@t45/contracts/models/ChartRun";
import { readContract } from "@t45/dynamic-renderer/model/programs";
import { readStepInput } from "@t45/dynamic-renderer/model/readStepInput";
import { toLabel } from "@t45/dynamic-renderer/words";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { ChartAutomationRepository } from "../automations/ChartAutomationRepository.ts";
import { ChartRunRepository } from "../automations/ChartRunRepository.ts";
import { ChartRuns, type StepOfRun } from "../automations/ChartRuns.ts";
import { AccessDenied, CurrentActor } from "@t45/contracts/auth/Authorization";
import { ChatService } from "../chats/ChatService.ts";
import * as ProjectAssistant from "./ProjectAssistant.ts";
import { makeActiveActor } from "../auth/Authentication.ts";
import type { Workflows } from "@t45/contracts/resources/Workflows";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import { SKIP_REASON_OF_CHAT_REFUSAL } from "../chats/AutomationRuns.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatEvents } from "../chats/ChatEvents.ts";
import { type ChatId, Refused } from "@t45/contracts/models/Chat";
import type { AutomationOrigin } from "@t45/contracts/models/ChatOrigin";
import { type Agent, canUse } from "@t45/contracts/models/Agent";
import { canWorkSteps } from "@t45/contracts/models/Workflow";
import type { Attachment, AttachmentId } from "@t45/contracts/models/Attachment";
import { type CollectionRecord, pickRecordFields } from "@t45/contracts/models/Collection";
import {
  type Notification,
  NotificationId,
  type NotificationKind,
} from "@t45/contracts/models/Notification";
import { generateId } from "@t45/contracts/models/primitives";
import { Refused as UserRefused } from "@t45/contracts/models/User";
import {
  type AutomationSkipReason,
  automationTriggerOf,
  mentions,
  stepInTicket,
  childSteps,
  ancestorSteps,
  putTicketStep,
  completeTicketStep,
  currentStep,
  ticketStartRefusal,
  applyWorkflowEdits,
  changedLayouts,
  changedCalculatorPresentation,
  isLayoutChangeOnly,
  setCalculatorPresentation,
  setLayouts,
  canAttachAgent,
  canEditWorkflow,
  canSetWorkflowEditors,
  stepIds,
  stepNodes,
  type WorkflowActor,
  findStep,
  hasRequiredInputs,
  ownFields,
  isActionable,
  isLive,
  canManageProject,
  isProjectAdmin,
  ticketAccess,
  canSeeStep,
  canReadStepHistory,
  isPreviousStep,
  topLevelStep,
  stepsAssignedUnder,
  stepInputFields,
  stepEntryRefusal,
  hasValidInputs,
  isSameInput,
  occupiedStep,
  stepCompletionRefusal,
  lastAdminRefusal,
  isReviewedField,
  proposalFiltersRefusal,
  proposalRefusal,
  withReviewedProposals,
  getProposalSourceKeys,
  forwardedFieldIds,
  withOpenCandidates,
  withRecordAssociation,
  retainRecordAssociations,
  recordReviewsOf,
  getComparisonSources,
  getComparisonRefusal,
  withEditedStepValues,
  confirmRecordEntry as withConfirmedRecordEntry,
  Step,
  type StepAutomationId,
  StepDefinition,
  type Ticket,
  type Project,
  type Workflow,
  type TicketAccess,
  type WorkflowEdit,
  type WorkflowVersion,
  Refused as WorkflowRefused,
} from "@t45/contracts/models/Workflow";
import {
  defaultValues,
  type Field,
  type FieldValues,
  fieldValueProblem,
  fileKeys,
  groupRows,
  holdsData,
  missingRow,
  resolveFieldPath,
  recordKeys,
  rowIds,
  valuesProblem,
} from "@t45/contracts/models/Field";
import type { AssignmentView } from "@t45/contracts/resources/Assignments";
import {
  applyScriptResultValues,
  getScriptOutputFields,
  readScriptCalculator,
  readScriptExport,
  readScriptResultValues,
} from "@t45/contracts/models/StepCalculator";
import { buildFieldViews } from "@t45/core/fieldViews";
import { NotFound } from "@t45/contracts/resources/errors";
import { STEP_COMPLETION_CAPABILITY_ID } from "@t45/contracts/resources/AgentTools";
import type { NotificationView } from "@t45/contracts/resources/Notifications";
import type {
  FieldView,
  StepFieldSelection,
  StepSnapshot,
  TicketSummaryView,
} from "@t45/contracts/resources/Workflows";
import { type StepAutomationView, StepView } from "@t45/contracts/resources/Workflows";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { AttachmentRepository, isAttachmentId } from "../attachments/AttachmentRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { CollectionRepository } from "../collections/CollectionRepository.ts";
import { CollectionService } from "../collections/CollectionService.ts";
import { type CommandLogEntry, CommandLogRepository } from "../persistence/CommandLogRepository.ts";
import { UserRepository } from "../org/UserRepository.ts";
import { NotificationRepository } from "./NotificationRepository.ts";
import {
  listDefaultColumns,
  resolveRecordDisplay,
  resolveTableLayout,
} from "@t45/contracts/models/Layout";
import { acceptsCalculationEdits } from "@t45/contracts/models/CalculationReview";
import { SUPPORT_BOARD, supportRequestTitle, supportSteps } from "./SupportBoard.ts";
import { makeScriptCalculations, SCRIPT_RESULT_KEY } from "./ScriptCalculations.ts";
import { TicketRepository } from "./TicketRepository.ts";
import { WorkflowRepository } from "./WorkflowRepository.ts";
import { ProjectRepository } from "./ProjectRepository.ts";
import * as PerfTrace from "../PerfTrace.ts";

type WorkflowRpc = RpcGroup.Rpcs<typeof Workflows>;
type Payload<Tag extends string> = Rpc.Payload<Rpc.ExtractTag<WorkflowRpc, `workflows.${Tag}`>>;

const toFile = ({ id, name, uploader, createdAt }: Attachment) => ({
  id,
  name,
  uploader,
  createdAt,
});

/** Encoding the view drops what it doesn't name: the description and the steps' values. */
const summaryOf = (ticket: Ticket): TicketSummaryView => ({
  ...ticket,
  currentStep: currentStep(ticket),
});

const NOTIFICATIONS_LIMIT = 50;

const STEP_FILE_TYPE = "application/octet-stream";

const stepFileForChat = (file: Attachment) => ({
  type: "file" as const,
  id: file.id,
  name: file.name,
  mimeType: STEP_FILE_TYPE,
  sizeBytes: file.sizeBytes,
});

const sameStepView = Schema.toEquivalence(StepView);

type LinkedRecord = FieldView["records"][number];

/** A record's values at `fieldIds`, and inside them, as a group's rows sit under its id. */
const pickValues = (record: LinkedRecord, fieldIds: ReadonlyArray<string>): LinkedRecord => ({
  ...record,
  values: Object.fromEntries(
    Object.entries(record.values).filter(([path]) =>
      fieldIds.some((id) => path === id || path.startsWith(`${id}.`)),
    ),
  ),
});

/** The fields a records field's table and cards show of each record, with the links they open. */
const listShownFieldIds = ({ collection, recordTableColumns }: FieldView) => {
  if (collection === null) return [];
  const table = resolveTableLayout(
    collection.fields,
    collection.layout,
    listDefaultColumns(collection),
  );
  const display = resolveRecordDisplay(collection);
  const shown = new Set([
    collection.primaryKeyFieldId,
    ...(recordTableColumns ?? table.columns.map(({ field }) => field.id)),
    ...table.sortBy.map(({ field }) => field),
    ...[display.image, display.title, display.subtitle, display.highlight]
      .concat(display.badges, display.extra)
      .flatMap((field) => (field === undefined ? [] : [field.id])),
  ]);
  for (const field of collection.fields)
    if (field.type === "url" && field.displayLinkOn !== undefined && shown.has(field.displayLinkOn))
      shown.add(field.id);
  return [...shown];
};

const summarizeFieldRecords = (views: ReadonlyArray<FieldView>): Array<FieldView> =>
  views.map((view) => ({
    ...view,
    records: view.records.map((record) => pickValues(record, listShownFieldIds(view))),
    rows: view.rows.map((row) => ({ ...row, fields: summarizeFieldRecords(row.fields) })),
  }));

type StepRecords = Pick<
  StepView,
  "inputs" | "fields" | "otherSteps" | "proposals" | "calculatedReview"
>;

/**
 * The step with its linked records cut to what their tables and cards show; the items a
 * calculation lists stay whole, as its people fill them in.
 */
const summarizeStepRecords = <V extends StepRecords>(view: V): V => {
  const itemsKey = view.calculatedReview?.items?.fieldId;
  return {
    ...view,
    inputs: view.inputs.map((input) =>
      input.key === itemsKey ? input : summarizeFieldRecords([input])[0]!,
    ),
    fields: summarizeFieldRecords(view.fields),
    otherSteps: view.otherSteps.map((other) => ({
      ...other,
      fields: summarizeFieldRecords(other.fields),
    })),
    proposals: view.proposals.map((proposal) => {
      const field = view.fields.find(({ key }) => key === proposal.fieldKey);
      return proposal.record === null || field === undefined
        ? proposal
        : { ...proposal, record: pickValues(proposal.record, listShownFieldIds(field)) };
    }),
  };
};

/** Every record the step links. */
const listStepRecords = (view: StepRecords): Array<LinkedRecord> => {
  const inFields = (views: ReadonlyArray<FieldView>): Array<LinkedRecord> =>
    views.flatMap((field) => [
      ...field.records,
      ...field.rows.flatMap((row) => inFields(row.fields)),
    ]);
  return [
    ...inFields(view.inputs),
    ...inFields(view.fields),
    ...view.otherSteps.flatMap((other) => inFields(other.fields)),
    ...view.proposals.flatMap(({ record }) => (record === null ? [] : [record])),
  ];
};
const encodeCompactJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const isAutomationId = Schema.is(AutomationId);
/** Why a statechart didn't start on a step, by why its run was refused. */
const SKIP_REASON_OF_RUN_REFUSAL: Partial<Record<ChartRunRefused["reason"], AutomationSkipReason>> =
  {
    automation_unavailable: "automation_unavailable",
    agent_unavailable: "automation_unavailable",
    unfinished: "statechart_not_ready",
    unchecked: "statechart_not_ready",
    runs_itself: "statechart_not_ready",
    wrong_input: "wrong_input",
    file_unavailable: "file_unavailable",
  };
/** A person's comment that mentioned the automation, which its run answers. */
interface Request {
  readonly author: string;
  readonly isAssignee: boolean;
  /** Whether the step or its ticket is done, so nothing on it changes. */
  readonly isClosed: boolean;
  readonly body: string;
}
const requestText = (request: Request | undefined) =>
  request === undefined
    ? ""
    : [
        `${request.author}${request.isAssignee ? ", who has this step," : ""} mentioned you in a comment on this step:`,
        request.body,
        ...(request.isClosed
          ? ["This step is closed: nothing on it changes any more, so answer only."]
          : []),
        "Help them as your task says, doing what it asks or answering it, also about what they do on this step: they see the step as you do, and work on it as its instructions and fields say. The step's tools let you do what they can do. Keep to what they asked: the rest of the step, and what you can't do beyond it, is not your reply's business unless they ask. Once done, reply to them with step_comment, saying what you did, what of it is left for a person, or answering them.",
      ].join("\n\n");
/** What only a person does on a step, for agents to prepare and hand over rather than try. */
const FOR_PEOPLE =
  "A person alone approves or discards proposals, sets fields marked isReviewed and approves a calculated result: prepare what you can, then say what is left for them.";

/** Who starts a run on a step, and whether entering the step does rather than they. */
interface RunStart {
  readonly startedByActorId: string;
  readonly isAutomatic: boolean;
}

/** What a run of a step's automation is of, and where. */
type StepRun = StepOfRun & { readonly automationId: StepAutomationId };

/** A ticket with its project and the version of the workflow it runs on. */
interface Work {
  readonly project: Project;
  readonly version: WorkflowVersion;
  ticket: Ticket;
}

const make = Effect.gen(function* () {
  const scripts = yield* makeScriptCalculations;
  const workflows = yield* WorkflowRepository;
  const projects = yield* ProjectRepository;
  const tickets = yield* TicketRepository;
  const notifications = yield* NotificationRepository;
  const users = yield* UserRepository;
  const agents = yield* AgentRepository;
  const capabilities = yield* CapabilityRepository;
  const automations = yield* AutomationRepository;
  const chartAutomations = yield* ChartAutomationRepository;
  const chartRuns = yield* ChartRuns;
  const chartRunRepository = yield* ChartRunRepository;
  const files = yield* AttachmentRepository;
  const commandLog = yield* CommandLogRepository;
  const collections = yield* CollectionRepository;
  const collectionRecords = yield* CollectionRecordRepository;
  const collectionAccess = yield* CollectionService;
  /** Records with the files their values hold, fetched in a single attachment query. */
  const recordViews = (records: ReadonlyArray<CollectionRecord>, fields: ReadonlyArray<Field>) => {
    const idsByRecord = records.map((record) =>
      fileKeys(fields, record.values)
        .map((key) => record.values[key])
        .filter(isAttachmentId),
    );
    const allIds = [...new Set(idsByRecord.flat())];
    return files.forIds(allIds).pipe(
      Effect.map((held) => {
        const byId = new Map(held.map((file) => [file.id, file]));
        return records.map((record, index) => ({
          ...record,
          files: (idsByRecord[index] ?? []).flatMap((id) => {
            const file = byId.get(id);
            return file !== undefined && file.collectionId === record.collectionId
              ? [{ id: file.id, name: file.name }]
              : [];
          }),
        }));
      }),
    );
  };
  /** The views of `fields` with the records their records fields link, as long as those exist. */
  const linkRecords = (
    fields: ReadonlyArray<Field>,
    views: ReadonlyArray<FieldView>,
  ): Effect.Effect<Array<FieldView>> =>
    Effect.forEach(
      views,
      (view, at) =>
        Effect.gen(function* () {
          const field = fields[at];
          if (field?.type === "group")
            return {
              ...view,
              rows: yield* Effect.forEach(
                view.rows,
                (row) =>
                  Effect.map(linkRecords(field.fields, row.fields), (linked) => ({
                    ...row,
                    fields: linked,
                  })),
                { concurrency: "unbounded" },
              ),
            };
          if (field?.type !== "records") return view;
          const keys = recordKeys(view.value);
          const [collection, fetched] = yield* Effect.all(
            [
              collections.get(field.collectionId),
              collectionRecords.listByKeys(field.collectionId, keys),
            ],
            { concurrency: "unbounded" },
          );
          if (collection === null) return view;
          const byKey = new Map(fetched.map((record) => [record.key, record]));
          const linked = keys
            .map((key) => byKey.get(key))
            .filter((record): record is CollectionRecord => record !== undefined);
          return {
            ...view,
            collection: Struct.pick(collection, [
              "id",
              "title",
              "fields",
              "primaryKeyFieldId",
              "columnOrder",
              "layout",
            ]),
            records: yield* recordViews(linked, collection.fields),
          };
        }),
      { concurrency: "unbounded" },
    );
  /** The fields with their values, the files those values hold and the records they link. */
  const buildCurrentStepFieldViews = (fields: ReadonlyArray<Field>, values: Step["values"]) =>
    files.forIds(Object.values(values).filter(isAttachmentId)).pipe(
      Effect.flatMap((held) =>
        linkRecords(
          fields,
          buildFieldViews(fields, values, (id) => held.find((file) => file.id === id) ?? null),
        ),
      ),
    );

  const chats = yield* ChatService;
  const chatRepository = yield* ChatRepository;
  const changes = yield* (yield* ChatEvents).subscribe(
    (change) => change.kind === "chat" || change.kind === "posted",
  );
  yield* changes.pipe(
    Stream.runForEach((change) =>
      Effect.gen(function* () {
        if (change.kind === "missed") return yield* tickets.publishChange();
        const origin = yield* chatRepository.origins.get(change.chatId);
        if (origin?.kind === "automation" && origin.trigger.type === "step")
          yield* tickets.publishChange(origin.trigger.ticketId);
      }),
    ),
    Effect.forkScoped,
  );
  const { transaction } = tickets;
  const projectAccess = yield* ProjectAssistant.makeAccess;
  const activeActor = yield* makeActiveActor;

  const found = <A>(effect: Effect.Effect<A | null>) =>
    effect.pipe(
      Effect.filterOrFail(
        (value) => value !== null,
        () => new NotFound(),
      ),
    );

  const actorOf = (id: string) =>
    activeActor(id).pipe(
      Effect.map((actor): WorkflowActor => ({
        id,
        isOrgAdmin: actor?.role === "admin",
      })),
    );
  const isActivePerson = (id: string) =>
    users.get(id).pipe(Effect.map((user) => user?.state === "active"));

  const requireValidPerson = Effect.fnUntraced(function* (id: string) {
    if (!(yield* isActivePerson(id))) {
      return yield* new WorkflowRefused({ reason: "invalid_people_ref" });
    }
  });

  const activeAdminIds = (project: Project) => Effect.filter(project.adminUserIds, isActivePerson);

  /** The workflow's steps, by definition id, an active person is a member of in the project. */
  const memberOf = Effect.fnUntraced(function* (userId: string, projectId: string) {
    const [actor, stepIds] = yield* Effect.all(
      [activeActor(userId), projects.members.stepIdsOf(projectId, userId)],
      { concurrency: "unbounded" },
    );
    return new Set(actor !== null ? stepIds : []);
  });

  const notify = Effect.fnUntraced(function* (input: {
    readonly kind: NotificationKind;
    readonly to: string | null;
    readonly project: Project;
    readonly step: Step;
    readonly actorId: string | null;
  }) {
    if (input.to === null || input.to === input.actorId) return;
    if ((yield* users.get(input.to)) === null && (yield* agents.get(input.to)) === null) return;
    yield* notifications.insert(input.to, {
      id: NotificationId.make(generateId()),
      kind: input.kind,
      stepId: input.step.id,
      projectId: input.project.id,
      isRead: false,
      createdAt: yield* DateTime.now,
    });
  });

  /** Tells the project's admins that it names someone who left as a step's default assignee. */
  const tellAdmins = Effect.fnUntraced(function* (project: Project) {
    const kind = "names_deactivated";
    const at = yield* DateTime.now;
    for (const userId of yield* activeAdminIds(project)) {
      if (yield* notifications.hasUnreadNotice({ userId, kind, projectId: project.id })) continue;
      yield* notifications.insert(userId, {
        id: NotificationId.make(generateId()),
        kind,
        stepId: null,
        projectId: project.id,
        isRead: false,
        createdAt: at,
      });
    }
  });

  /** Logs a successful command; call it inside the command's transaction. */
  const record = Effect.fnUntraced(function* (
    command: WorkflowRpc["_tag"],
    actorId: string,
    target: Pick<CommandLogEntry, "workflowId" | "projectId" | "ticketId" | "stepId">,
    details: CommandLogEntry["details"] = {},
  ) {
    const chatId = Option.getOrUndefined(yield* Effect.serviceOption(CurrentActor))?.chatId ?? null;
    yield* commandLog.append({
      command,
      actorId,
      chatId,
      ...target,
      details,
      createdAt: yield* DateTime.now,
    });
  });
  const targetOf = (work: Work, step?: Step) => ({
    projectId: work.project.id,
    ticketId: work.ticket.id,
    stepId: step?.id,
  });

  /** A ticket's steps are entered from its own version, which never changes once adopted. */
  const definitionOf = (work: Work, step: Step) =>
    findStep(work.version.steps, step.stepDefinitionId)!.step;

  const nameOf = (work: Work, step: Step) => definitionOf(work, step).name;

  const stepIn = (work: Work, stepId: string) => stepInTicket(work.ticket, stepId);
  const putStep = (work: Work, step: Step) => {
    work.ticket = putTicketStep(work.ticket, step);
  };

  const save = (work: Work) =>
    tickets.transaction(
      tickets
        .update(work.ticket)
        .pipe(Effect.andThen(scripts.schedule(work.ticket.id, work.version.steps))),
    );
  const workOf = Effect.fnUntraced(function* (ticket: Ticket) {
    const [project, version] = yield* Effect.all(
      [
        found(projects.get(ticket.projectId)),
        found(workflows.versions.get(ticket.workflowVersionId)),
      ],
      { concurrency: "unbounded" },
    );
    return { project, version, ticket };
  });
  const adoptedOf = (project: Project) =>
    project.workflowVersionId === null
      ? Effect.succeed(null)
      : workflows.versions.get(project.workflowVersionId);
  /** A workflow always has a version: its first is made with it. */
  const versionsOf = (workflowId: string) => workflows.versions.listForWorkflow(workflowId);
  const latestOf = (workflowId: string) =>
    Effect.map(versionsOf(workflowId), (versions) => versions.at(-1)!);

  const loadTicket = (ticketId: string) =>
    found(tickets.get(ticketId)).pipe(Effect.flatMap(workOf));

  const loadStep = Effect.fnUntraced(function* (stepId: string) {
    const work = yield* found(tickets.getByStepId(stepId)).pipe(Effect.flatMap(workOf));
    const step = stepIn(work, stepId);
    if (step === null) return yield* new NotFound();
    return { work, step };
  });

  const accessOf = (work: Work, userId: string) =>
    Effect.map(memberOf(userId, work.project.id), (steps) =>
      ticketAccess(steps, work.version, work.ticket),
    );
  /** A step someone doesn't see is as good as missing, whatever they manage. */
  const requireSees = Effect.fnUntraced(function* (work: Work, step: Step, userId: string) {
    if (!canSeeStep(yield* accessOf(work, userId), work.ticket, step)) return yield* new NotFound();
  });

  const loadRunStep = Effect.fnUntraced(function* ({ ticketId, stepId, automationId }: StepRun) {
    const work = yield* loadTicket(ticketId);
    const step = stepIn(work, stepId);
    if (step === null || !definitionOf(work, step).automationIds.includes(automationId))
      return yield* new NotFound();
    return { work, step };
  });
  const loadAutomationStep = ({ trigger }: AutomationOrigin) =>
    trigger.type === "step" ? loadRunStep(trigger) : Effect.fail(new NotFound());
  /** Where the running chat a request comes from started, or null for a request from no chat. */
  const chatOrigin = Effect.gen(function* () {
    const chatId = Option.getOrUndefined(yield* Effect.serviceOption(CurrentActor))?.chatId;
    return chatId === undefined ? null : yield* chatRepository.origins.get(chatId);
  });
  /** A running chat's agent reaches only its conversation's project. */
  const requireChatProject = Effect.fnUntraced(function* (projectId: string) {
    const origin = yield* chatOrigin;
    if (origin !== null && (origin.kind !== "conversation" || origin.projectId !== projectId))
      return yield* new NotFound();
  });
  /** A step as a request reaches it: an automation's run reaches only its own. */
  const loadStepFor = Effect.fnUntraced(function* (stepId: string) {
    const origin = yield* chatOrigin;
    if (origin?.kind === "automation") {
      const loaded = yield* loadAutomationStep(origin);
      if (loaded.step.id !== stepId) return yield* new NotFound();
      return { ...loaded, isAutomationRun: true };
    }
    if (origin?.kind === "program") {
      if (origin.step?.stepId !== stepId) return yield* new NotFound();
      return { ...(yield* loadStep(stepId)), isAutomationRun: true };
    }
    // A conversation held on a step reaches only that step.
    if (origin !== null && origin.stepId !== null && origin.stepId !== stepId)
      return yield* new NotFound();
    const loaded = yield* loadStep(stepId);
    if (origin !== null && origin.projectId !== loaded.work.project.id)
      return yield* new NotFound();
    return { ...loaded, isAutomationRun: false };
  });
  const loadForCommand = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    const { work, step, isAutomationRun } = yield* loadStepFor(stepId);
    yield* requireSees(work, step, actorId);
    yield* isAutomationRun ? requireWorkingStep(work, step) : requireOpen(work);
    return { work, step };
  });
  const requireActionable = (step: Step) =>
    isActionable(step)
      ? Effect.void
      : Effect.fail(new WorkflowRefused({ reason: "step_not_actionable" }));
  /** A done or cancelled ticket is closed for good: nothing changes it. */
  const requireOpen = (work: Work) =>
    work.ticket.status.type === "open"
      ? Effect.void
      : Effect.fail(new WorkflowRefused({ reason: "ticket_not_open" }));
  const requireWorkingStep = (work: Work, step: Step) =>
    Effect.andThen(requireOpen(work), requireActionable(step));

  const requireReason = (reason: string) => {
    const trimmed = reason.trim();
    return trimmed
      ? Effect.succeed(trimmed)
      : Effect.fail(new WorkflowRefused({ reason: "reason_required" }));
  };

  /** Finds the project for someone who manages it. */
  const loadManaged = Effect.fnUntraced(function* (actorId: string, idOrSlug: string) {
    const project = yield* found(projects.getByIdOrSlug(idOrSlug));
    if (!canManageProject(yield* actorOf(actorId), project))
      return yield* new WorkflowRefused({ reason: "not_project_admin" });
    return project;
  });

  const pairWithWorkflows = Effect.fnUntraced(function* (list: ReadonlyArray<Project>) {
    const byId = new Map((yield* workflows.list).map((workflow) => [workflow.id, workflow]));
    return list.flatMap((project) => {
      const workflow = byId.get(project.workflowId);
      return workflow === undefined ? [] : [{ project, workflow }];
    });
  });

  /** The runs of the step's automations, oldest first: those in chats, and those of statecharts. */
  const stepRuns = (work: Work, step: Step) => {
    const place = { ticketId: work.ticket.id, stepId: step.id };
    return Effect.all(
      {
        inChats: chatRepository.origins.listByTrigger(place),
        ofCharts: chartRunRepository.listForStep(place),
      },
      { concurrency: "unbounded" },
    );
  };
  /**
   * Stops the step's runs that `matches` names, and returns the automation of each. `closing`, the
   * run that asks to complete the step, only skips its next phases. A run is locked before the
   * ticket is saved, as its end does.
   */
  const stopStepRuns = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    matches: (automationId: StepAutomationId) => boolean = () => true,
    closing: ChatId | null = null,
  ) {
    const stopped: Array<StepAutomationId> = [];
    const { inChats, ofCharts } = yield* stepRuns(work, step);
    for (const { chatId, status, trigger } of inChats) {
      if (status !== "running" || !matches(trigger.automationId)) continue;
      if (chatId === closing) yield* chats.closeStep(chatId);
      else if (yield* chats.stopAutomation(chatId)) stopped.push(trigger.automationId);
    }
    for (const run of ofCharts) {
      if (isRunOver(run) || !matches(run.automationId)) continue;
      if (yield* chartRuns.stop(run.id)) stopped.push(run.automationId);
      yield* tickets.publishChange(work.ticket.id);
    }
    return stopped;
  });

  /**
   * The linked records an automation's first message shows: an input's with only the columns its
   * table shows, none of the step's own. Its tools read the rest.
   */
  const summarizeRecords = (views: ReadonlyArray<FieldView>, isInput: boolean): Array<FieldView> =>
    views.map((view) => {
      const { collection } = view;
      const columns =
        view.recordTableColumns ??
        (collection === null
          ? []
          : resolveTableLayout(
              collection.fields,
              collection.layout,
              listDefaultColumns(collection),
            ).columns.map((column) => column.field.id));
      return {
        ...view,
        rows: view.rows.map((row) => ({ ...row, fields: summarizeRecords(row.fields, isInput) })),
        records: isInput ? view.records.map((record) => pickValues(record, columns)) : [],
      };
    });

  const buildAutomationContext = Effect.fnUntraced(function* (work: Work, step: Step) {
    const definition = definitionOf(work, step);
    const containing = ancestorSteps(work.ticket, step);
    const [builtInputs, fieldViews, stepComments, stepFiles] = yield* Effect.all(
      [
        buildInputs(work, step),
        buildStepFieldViews(work, step),
        tickets.comments(step.id),
        files.forStep(step.id),
      ],
      { concurrency: "unbounded" },
    );
    return {
      projectName: work.project.name,
      ticketTitle: work.ticket.title,
      ticketDescription: work.ticket.description,
      stepName: nameOf(work, step),
      instructions: definition.instructions,
      parents: containing.toReversed().map((parent) => ({
        name: nameOf(work, parent),
        instructions: definitionOf(work, parent).instructions,
      })),
      inputs: summarizeRecords(builtInputs.inputs, true),
      fields: summarizeRecords(fieldViews, false),
      comments: stepComments.map(({ author, body, createdAt }) => ({
        author,
        body,
        createdAt: DateTime.formatIso(createdAt),
      })),
      attachments: stepFiles.filter((file) => file.fieldKey !== null).map(toFile),
    };
  });

  const buildFieldFileIds = (fields: ReadonlyArray<FieldView>): ReadonlyArray<string> =>
    fields.flatMap((field) =>
      field.file === null
        ? field.rows.flatMap((row) => buildFieldFileIds(row.fields))
        : [field.file.id],
    );

  const formatAutomationContext = (brief: unknown) =>
    ["```json", JSON.stringify(brief), "```"].join("\n");

  const describeField = ({ id: key, label, type }: Field) => ({ key, label, type });
  const listAutomationFields = (work: Work, step: Step) => ({
    inputs: stepInputFields(work.version.steps, work.ticket, definitionOf(work, step)).map(
      ({ source, field }) => ({ ...describeField(field), sourceStepId: source.stepDefinitionId }),
    ),
    fields: definitionOf(work, step).fields.map((field) => ({
      ...describeField(field),
      ...(isReviewedField(field) ? { isReviewed: true } : {}),
    })),
  });

  const buildAutomationInput = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    automation: Pick<Automation, "prompt" | "stepContext">,
    handoff?: Handoff,
    request?: Request,
  ) {
    if (automation.stepContext === "on_demand") {
      const definition = definitionOf(work, step);
      return {
        text: [
          `You are working on "${definition.name}" of "${work.ticket.title}" in "${work.project.name}".`,
          automation.prompt,
          "Use step_get_fields to read the input and output values you need. The list below identifies the input and output fields available to you. Use step_propose_value for reviewed fields and step_set_field for other fields.",
          encodeCompactJson(listAutomationFields(work, step)),
          FOR_PEOPLE,
          handoff === undefined ? "" : formatHandoff(handoff),
          requestText(request),
        ]
          .filter(Boolean)
          .join("\n\n"),
        attachments: [],
      };
    }
    const brief = yield* buildAutomationContext(work, step);
    const instructions = brief.instructions.trim();
    const subject =
      brief.parents.length === 0
        ? `the step "${brief.stepName}"`
        : `the sub-step "${brief.stepName}" of ${brief.parents.map((parent) => `"${parent.name}"`).join(" › ")}`;
    return {
      text: [
        `You contribute to ${subject} of "${brief.ticketTitle}" in the project "${brief.projectName}". The step is below as JSON: its instructions, the fields of earlier steps it reads as inputs, its own fields, its comments and its files. That is all you can see of this ticket.`,
        "Fill the step's fields with step_set_field, using each field's key and type below; a repeatable group's rowFields name the fields of its rows; a records field shows its collection and the keys of the records it links, an input's records with only the columns of its table (read more of them with step_get_fields), and takes the keys of all the records it links, so save a new record with the collection tools before you add its key. Read the step again with step_get_step, share results with step_comment, and put a file in a file field with step_attach. Each tool returns the actual operation result, or exactly why it refused. When your contribution is finished, end the conversation.",
        "Step comments and text fields marked isMarkdown are rendered as Markdown. Use short paragraphs separated by blank lines, lists for separate points, and labelled links for sources. Use actual newline characters in the saved text, not literal backslash-n sequences. Send Markdown directly, without an enclosing code fence; keep plain text in fields not marked isMarkdown.",
        "You work in a folder of your own. Follow AGENTS.md if it is there.",
        instructions ? `Instructions for this step:\n${instructions}` : "",
        formatAutomationContext(brief),
        `Your automation: ${automation.prompt}. Other people and automations may work on this step at the same time. Do not wait for their work or unrelated fields and sub-steps to be complete.`,
        FOR_PEOPLE,
        handoff === undefined ? "" : formatHandoff(handoff),
        requestText(request),
      ]
        .filter(Boolean)
        .join("\n\n"),
      attachments: (yield* files.forIds([
        ...new Set([
          ...buildFieldFileIds([...brief.inputs, ...brief.fields]),
          ...brief.attachments.map((file) => file.id),
        ]),
      ])).map(stepFileForChat),
    };
  });
  /** `skipReason` is why the automation's later phases didn't start, if some were left. */
  const automationEnded = Effect.fnUntraced(function* (
    run: StepRun,
    actorId: string | null,
    skipReason: AutomationSkipReason | null,
  ) {
    const loaded = yield* loadRunStep(run).pipe(Effect.option);
    if (Option.isNone(loaded)) return;
    const { work, step } = loaded.value;
    const { automationId } = run;
    if (skipReason !== null) {
      const skipped = { automationId, reason: skipReason, at: yield* DateTime.now };
      putStep(work, { ...step, skippedAutomations: [...(step.skippedAutomations ?? []), skipped] });
      yield* save(work);
    }
    yield* startFinishedAutomations(work, stepIn(work, step.id)!, automationId);
    yield* notify({
      kind: "automation_ended",
      to: step.assignee,
      project: work.project,
      step,
      actorId,
    });
  });
  /** Only a person can move the run on. */
  const automationWaits = Effect.fnUntraced(function* (run: StepRun) {
    const loaded = yield* loadRunStep(run).pipe(Effect.option);
    if (Option.isNone(loaded)) return;
    const { work, step } = loaded.value;
    yield* notify({
      kind: "automation_waiting",
      to: step.assignee,
      project: work.project,
      step,
      actorId: null,
    });
  });
  /** Whether `actorId` may run the agent on `step`, which the agent must see itself. */
  const canRunOnSteps = Effect.fnUntraced(function* (
    agentId: string,
    actorId: string,
    work: Work,
    step: Step,
  ) {
    const [agent, access, agentCaps] = yield* Effect.all(
      [agents.get(agentId), accessOf(work, agentId), capabilities.listForAgent(agentId)],
      { concurrency: "unbounded" },
    );
    if (agent === null) return false;
    return (
      canWorkSteps(agent, agentCaps) &&
      canUse(agent, actorId) &&
      // A done step's agent reads it as people do, to answer about it.
      (canSeeStep(access, work.ticket, step) || canBrowseHistory(work, access, step))
    );
  });
  const getAutomation = Effect.fnUntraced(function* (id: StepAutomationId) {
    const automation = yield* automations.get(AutomationId.make(id));
    return automation ?? (yield* chartAutomations.get(ChartAutomationId.make(id)));
  });
  /**
   * Whoever runs a step's automation must be able to use its agent. A statechart runs for a person,
   * who may use it whatever agents it has.
   */
  const requireStepAutomation = Effect.fnUntraced(function* (
    id: StepAutomationId,
    actorId: string,
    work: Work,
    step: Step,
  ) {
    const automation = yield* getAutomation(id);
    if (automation === null) return yield* refuse("invalid_automations");
    const canRun =
      "blueprint" in automation
        ? isActivePerson(actorId)
        : canRunOnSteps(automation.agentId, actorId, work, step);
    return (yield* canRun) ? automation : yield* refuse("invalid_automations");
  });
  const runTitleOf = (work: Work, step: Step) =>
    `${work.ticket.title} · ${nameOf(work, step)}`.slice(0, 200).trim();
  /**
   * Starts the automation on the step in a new chat, on the caller's commit. Whoever starts it must
   * be able to run each phase's agent too: it goes only as far as they can.
   */
  const startAgentRun = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    automation: Automation,
    trigger: RunStart,
    request?: Request,
  ) {
    const next = step.status.type === "working" ? (automation.nextPhases ?? []) : [];
    const canRun = yield* Effect.forEach(next, ({ agentId }) =>
      canRunOnSteps(agentId, trigger.startedByActorId, work, step),
    );
    const nextPhases = next.filter((_, index) => !canRun.slice(0, index + 1).includes(false));
    yield* chats.startAutomation(
      {
        type: "step",
        ticketId: work.ticket.id,
        stepId: step.id,
        automationId: automation.id,
        ...trigger,
      },
      automation.agentId,
      {
        title: runTitleOf(work, step),
        input: yield* buildAutomationInput(work, step, automation, undefined, request),
        nextPhases,
        skipReason: nextPhases.length < next.length ? "automation_unavailable" : null,
      },
    );
  });
  /** Starts the statechart with what the step has for it, on the caller's commit. */
  const startChartRun = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    automation: ChartAutomation,
    { startedByActorId, isAutomatic }: RunStart,
  ) {
    const definition = definitionOf(work, step);
    const { input, missing } = readStepInput(readContract(automation.blueprint).input, {
      inputs: stepInputFields(work.version.steps, work.ticket, definition).map(
        ({ source, field }) => ({ field, values: source.values }),
      ),
      fields: definition.fields.map((field) => ({ field, values: step.values })),
    });
    if (missing.length > 0)
      return yield* new ChartRunRefused({
        reason: "wrong_input",
        detail: `This step has nothing for: ${missing.map(toLabel).join(", ")}.`,
      });
    yield* chartRuns.start({
      automationId: automation.id,
      input,
      startedByUserId: startedByActorId,
      step: { ticketId: work.ticket.id, stepId: step.id },
      isAutomatic,
    });
    yield* tickets.publishChange(work.ticket.id);
  });
  const startStepRun = (
    work: Work,
    step: Step,
    automation: Automation | ChartAutomation,
    trigger: RunStart,
  ) =>
    "blueprint" in automation
      ? startChartRun(work, step, automation, trigger)
      : startAgentRun(work, step, automation, trigger);
  /**
   * Starts the automations the project runs on the step for `trigger`, using each agent's own
   * access, and returns why each that couldn't start didn't. It runs in the same transaction as
   * what triggers it, so the runs start once.
   */
  const startTriggeredAutomations = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    trigger: "step_entry" | "entry_automations_finished",
  ) {
    const at = yield* DateTime.now;
    const skipped = yield* Effect.forEach(
      definitionOf(work, step).automationIds.filter(
        (id) => automationTriggerOf(work.project, step.stepDefinitionId, id) === trigger,
      ),
      (automationId) =>
        Effect.gen(function* () {
          if (step.assignee === null) return "no_assignee" as const;
          const automation = yield* Effect.option(
            requireStepAutomation(automationId, step.assignee, work, step),
          );
          if (Option.isNone(automation)) return "automation_unavailable" as const;
          yield* startStepRun(work, step, automation.value, {
            startedByActorId: step.assignee,
            isAutomatic: true,
          });
          yield* record("workflows.runStepAutomation", step.assignee, targetOf(work, step), {
            automationId,
            isAutomatic: true,
          });
          return null;
        }).pipe(
          Effect.catchTags({
            ChatRefused: (refused) => {
              const reason = SKIP_REASON_OF_CHAT_REFUSAL[refused.reason];
              return reason === undefined ? Effect.die(refused) : Effect.succeed(reason);
            },
            ChartRunRefused: (refused) => {
              const reason = SKIP_REASON_OF_RUN_REFUSAL[refused.reason];
              return reason === undefined ? Effect.die(refused) : Effect.succeed(reason);
            },
          }),
          Effect.map((reason) => (reason === null ? null : { automationId, reason, at })),
        ),
    );
    return skipped.filter((entry) => entry !== null);
  });
  /**
   * Starts the automations the project runs when a ticket enters the step. Each that can't start
   * leaves the step entered and keeps why on the step.
   */
  const startEntryAutomations = Effect.fnUntraced(function* (work: Work, step: Step) {
    const skippedAutomations = yield* startTriggeredAutomations(work, step, "step_entry");
    if (skippedAutomations.length > 0) putStep(work, { ...step, skippedAutomations });
  });
  /**
   * Once the last of the step's entry automations ends, each one's latest run having completed or
   * been stopped, starts the automations the project runs when they finish.
   */
  const startFinishedAutomations = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    ended: StepAutomationId,
  ) {
    const isEntry = (id: StepAutomationId) =>
      automationTriggerOf(work.project, step.stepDefinitionId, id) === "step_entry";
    if (step.status.type !== "working" || !isEntry(ended)) return;
    const { inChats, ofCharts } = yield* stepRuns(work, step);
    if (inChats.some(({ status }) => status === "running")) return;
    if (!ofCharts.every(isRunOver)) return;
    const isEveryEntryDone = definitionOf(work, step)
      .automationIds.filter(isEntry)
      .every((id) => {
        const { status } =
          inChats.findLast(({ trigger }) => trigger.automationId === id) ??
          ofCharts.findLast(({ automationId }) => automationId === id) ??
          {};
        return status === "completed" || status === "stopped";
      });
    if (!isEveryEntryDone) return;
    const skipped = yield* startTriggeredAutomations(work, step, "entry_automations_finished");
    if (skipped.length === 0) return;
    putStep(work, {
      ...step,
      skippedAutomations: [...(step.skippedAutomations ?? []), ...skipped],
    });
    yield* save(work);
  });
  /** Starts the entry automations of the step and of the sub-steps entered with it, parents first. */
  const startEnteredAutomations = (work: Work, step: Step) =>
    Effect.forEach(
      work.ticket.steps.filter((entered) => topLevelStep(work.ticket, entered).id === step.id),
      (entered) => startEntryAutomations(work, entered),
      { discard: true },
    );
  const isStepMember = (work: Work, step: Step, userId: string) =>
    Effect.map(memberOf(userId, work.project.id), (steps) =>
      steps.has(topLevelStep(work.ticket, step).stepDefinitionId),
    );
  /**
   * The step goes to its default assignee, else to whoever started the ticket, else to
   * `inherited`: the first who is a member of it.
   */
  const enterStep = Effect.fnUntraced(function* (
    work: Work,
    definition: StepDefinition,
    parent: Step | null,
    inherited: string | null,
    actorId: string | null,
  ): Effect.fn.Return<Step> {
    const stepDefinitionId =
      parent === null ? definition.id : topLevelStep(work.ticket, parent).stepDefinitionId;
    const candidates = [
      work.project.defaultAssignees[definition.id],
      work.ticket.creatorUserId,
      inherited,
    ].flatMap((userId) => userId ?? []);
    const assignee = yield* Effect.findFirst(candidates, (userId) =>
      Effect.map(memberOf(userId, work.project.id), (steps) => steps.has(stepDefinitionId)),
    );
    const step = Step.make({
      stepDefinitionId: definition.id,
      status: { type: "working", at: yield* DateTime.now },
      parentStepId: parent?.id ?? null,
      assignee: Option.getOrNull(assignee),
      values: defaultValues(ownFields(definition)),
    });
    putStep(work, step);
    yield* notify({ kind: "to_do", to: step.assignee, project: work.project, step, actorId });
    for (const child of definition.subSteps) {
      yield* enterStep(work, child, step, step.assignee, actorId);
    }
    return step;
  });

  const resolveField = (work: Work, step: Step, path: string) => {
    const resolved = resolveFieldPath(ownFields(definitionOf(work, step)), path);
    if (typeof resolved === "string")
      return Effect.fail(new WorkflowRefused({ reason: "invalid_field_value", detail: resolved }));
    const missing = missingRow(resolved.rows, step.values);
    if (missing !== null) {
      const existing = rowIds(step.values[missing.groupPath]);
      return Effect.fail(
        new WorkflowRefused({
          reason: "invalid_field_value",
          detail: `${missing.groupPath} has no row ${missing.rowId}; its rows are ${existing.length === 0 ? "none yet" : existing.join(", ")}. Add a row by setting ${missing.groupPath} to its row ids, the new one included.`,
        }),
      );
    }
    return Effect.succeed(resolved.field);
  };

  const withoutRemovedRows = Effect.fnUntraced(function* (
    step: Step,
    path: string,
    keep: ReadonlyArray<string>,
  ) {
    const removed = (key: string | null) =>
      key !== null &&
      key.startsWith(`${path}.`) &&
      !keep.includes(key.slice(path.length + 1).split(".")[0] ?? "");
    for (const file of yield* files.forStep(step.id)) {
      if (removed(file.fieldKey)) yield* files.detach(file.id);
    }
    return Object.fromEntries(Object.entries(step.values).filter(([key]) => !removed(key)));
  });

  const buildStepFieldViews = (work: Work, step: Step) =>
    buildCurrentStepFieldViews(definitionOf(work, step).fields, step.values);

  /** A field's data without the options and layout used to display it in the app. */
  const readFieldValue = (
    field: Field,
    values: FieldValues,
    path: string,
    selection?: StepFieldSelection,
  ): Effect.Effect<Schema.Json> =>
    Effect.gen(function* () {
      const value = values[path] ?? null;
      if (field.type === "group") {
        const rows = yield* Effect.forEach(groupRows(field, value), (id) => {
          const prefix = id === null ? path : `${path}.${id}`;
          return Effect.forEach(field.fields, (child) =>
            Effect.map(
              readFieldValue(child, values, `${prefix}.${child.id}`),
              (value) => [child.id, value] as const,
            ),
          ).pipe(Effect.map((entries) => ({ id, values: Object.fromEntries(entries) })));
        });
        return { fields: field.fields.map(describeField), rows };
      }
      if (field.type === "records") {
        const requested = selection?.recordKeys;
        const columns = selection?.recordFields;
        const keys = recordKeys(value).filter(
          (key) => requested === undefined || requested.includes(key),
        );
        const records = yield* Effect.forEach(keys, (key) => {
          if (columns?.length === 0) return Effect.succeed({ key, values: {} });
          return Effect.map(collectionRecords.get(field.collectionId, key), (record) => {
            if (record === null) return null;
            return {
              key,
              values:
                columns === undefined ? record.values : pickRecordFields(record.values, columns),
            };
          });
        });
        return {
          collectionId: field.collectionId,
          records: records.filter((record) => record !== null),
        };
      }
      return value;
    });

  /** The fields of earlier steps the step declares as inputs: all it gets of them. */
  const buildInputs = (work: Work, step: Step, includeReviews = false) =>
    Effect.gen(function* () {
      // A later step's calculation also takes the candidates nobody reviewed: they show as linked.
      const read = new Map<string, Step>();
      const inputs = stepInputFields(work.version.steps, work.ticket, definitionOf(work, step)).map(
        ({ source, field }) => {
          const shown = read.get(source.id) ?? withOpenCandidates(work.version.steps, source);
          read.set(source.id, shown);
          return { source: shown, field };
        },
      );
      const bySource = new Map<Step, Array<Field>>();
      for (const { source, field } of inputs)
        bySource.set(source, [...(bySource.get(source) ?? []), field]);
      // Resolve links only among the fields the receiving step is allowed to read.
      const views = new Map(
        yield* Effect.forEach(
          [...bySource],
          ([source, fields]) =>
            Effect.map(
              buildCurrentStepFieldViews(fields, source.values),
              (shown) => [source.id, new Map(shown.map((field) => [field.key, field]))] as const,
            ),
          { concurrency: "unbounded" },
        ),
      );
      const shown = inputs.flatMap(({ source, field }) => {
        const view = views.get(source.id)?.get(field.id);
        return view === undefined ? [] : [{ source, field, view }];
      });
      const inputViews = shown.map(({ view }) => view);
      if (!includeReviews) return { inputs: inputViews };
      const inputRecordReviews = [...bySource].flatMap(([source, fields]) => {
        const indexOf = (id: string) =>
          shown.findIndex((input) => input.source.id === source.id && input.field.id === id);
        return recordReviewsOf(fields, source).flatMap((review) => {
          const recordsIndex = indexOf(review.recordsFieldId);
          const groupIndex = indexOf(review.groupFieldId);
          if (recordsIndex < 0 || groupIndex < 0) return [];
          return [
            {
              recordsIndex,
              groupIndex,
              recordKeyFieldId: review.recordKeyFieldId,
              entries: review.entries,
            },
          ];
        });
      });
      return { inputs: inputViews, inputRecordReviews };
    });

  const listProjects = Effect.fnUntraced(function* (actorId: string) {
    const actor = yield* actorOf(actorId);
    return yield* pairWithWorkflows(
      (yield* projects.list).filter((project) => canManageProject(actor, project)),
    );
  });

  const listStartableProjects = Effect.fnUntraced(function* (actorId: string) {
    const startable = [];
    for (const project of yield* projectAccess.list(actorId)) {
      const version = yield* adoptedOf(project);
      const memberSteps = yield* memberOf(actorId, project.id);
      const first = version?.steps[0];
      if (ticketStartRefusal(memberSteps, project, version) !== null || !version || !first)
        continue;
      const workflow = yield* found(workflows.get(project.workflowId));
      startable.push({
        ...project,
        workflowName: workflow.name,
        ...(first.titlePlaceholder ? { titlePlaceholder: first.titlePlaceholder } : {}),
        providedInputs: first.providedInputs,
        steps: version.steps.flatMap((step, index) =>
          memberSteps.has(step.id)
            ? [
                {
                  number: index + 1,
                  name: step.name,
                  ...(step.summary ? { summary: step.summary } : {}),
                },
              ]
            : [],
        ),
        startsOnEntry: first.automationIds.some(
          (automationId) => automationTriggerOf(project, first.id, automationId) === "step_entry",
        ),
      });
    }
    return startable;
  });

  const getProject = Effect.fnUntraced(function* (actorId: string, idOrSlug: string) {
    const project = yield* loadManaged(actorId, idOrSlug);
    return {
      project,
      workflow: yield* found(workflows.get(project.workflowId)),
      adopted: yield* adoptedOf(project),
      latest: yield* latestOf(project.workflowId),
      members: yield* projects.members.listForProject(project.id),
      // Encoding keeps a ticket's id, title and status: those who manage read nothing else of it.
      openTickets: yield* tickets.listOpenSummaries(project.id),
      canCancelTickets: isProjectAdmin(yield* actorOf(actorId), project),
    };
  });

  const getProjectBoard = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"getProjectBoard">,
  ) {
    const [project, actor] = yield* Effect.all(
      [found(projects.getByIdOrSlug(input.idOrSlug)), activeActor(actorId)],
      { concurrency: "unbounded" },
    );
    if (actor === null) return yield* new NotFound();
    if (project.workflowVersionId === null) {
      const steps = new Set(yield* projects.members.stepIdsOf(project.id, actorId));
      if (steps.size === 0) return yield* new NotFound();
      return yield* new WorkflowRefused({ reason: "not_adopted" });
    }
    const [stepIds, open, ticketVersions, adopted] = yield* Effect.all(
      [
        projects.members.stepIdsOf(project.id, actorId),
        tickets.listOpenSummaries(project.id),
        versionsOf(project.workflowId),
        adoptedOf(project),
      ],
      { concurrency: "unbounded" },
    );
    const steps = new Set(stepIds);
    // Someone who is a member of no step has no board, whatever they manage.
    if (steps.size === 0) return yield* new NotFound();
    const visible = open.filter((ticket) => {
      const current = currentStep(ticket);
      return current !== null && steps.has(current.stepDefinitionId);
    });
    const versionIds = new Set([
      project.workflowVersionId,
      ...visible.map((ticket) => ticket.workflowVersionId),
    ]);
    const versions = ticketVersions.filter(({ id }) => versionIds.has(id));
    const version = yield* found(
      Effect.succeed(
        versions.find(({ id }) => id === (input.versionId ?? project.workflowVersionId)) ?? null,
      ),
    );
    return {
      project,
      version,
      columns: version.steps.filter((step) => steps.has(step.id)),
      versions: versions.toReversed(),
      tickets: visible.filter((ticket) => ticket.workflowVersionId === version.id).map(summaryOf),
      canStartTicket: ticketStartRefusal(steps, project, adopted) === null,
    };
  });

  const refuse = (reason: WorkflowRefused["reason"]) => new WorkflowRefused({ reason });

  /** Finds the workflow for someone who edits it; an archived workflow no longer changes. */
  const loadEditable = Effect.fnUntraced(function* (actorId: string, workflowId: string) {
    const workflow = yield* found(workflows.get(workflowId));
    if (!canEditWorkflow(yield* actorOf(actorId), workflow))
      return yield* refuse("not_workflow_editor");
    if (workflow.isArchived) return yield* refuse("workflow_archived");
    return workflow;
  });

  /** Each automation the edits attach must be one `actorId` may attach to the workflow. */
  const requireAttachable = (
    actorId: string,
    workflow: Workflow,
    edits: ReadonlyArray<WorkflowEdit>,
    steps: ReadonlyArray<StepDefinition>,
  ) =>
    Effect.forEach(
      edits,
      Effect.fnUntraced(function* (edit) {
        if (edit.type === "set_step_calculator" && edit.calculator !== null) {
          const calculator = edit.calculator;
          if (
            (calculator.kind === "script" &&
              (!(yield* scripts.options(workflow, actorId)).some(
                ({ id }) => id === calculator.id,
              ) ||
                !(yield* scripts.canReadRecordInputs(actorId, steps, calculator)))) ||
            (calculator.exportTemplateId !== undefined &&
              !(yield* scripts.canAttachExport(workflow, calculator, actorId)))
          )
            return yield* refuse("invalid_calculator");
          return;
        }
        if (edit.type !== "attach_automation") return;
        const automation = yield* getAutomation(edit.automationId);
        if (automation !== null && "blueprint" in automation) return;
        const agent = automation === null ? null : yield* agents.get(automation.agentId);
        if (
          agent === null ||
          !canAttachAgent(agent, workflow, actorId, yield* capabilities.listForAgent(agent.id))
        )
          return yield* refuse("invalid_automations");
      }),
      { discard: true },
    );

  const bindExportTemplates = Effect.fnUntraced(function* (
    actorId: string,
    workflowId: string,
    steps: ReadonlyArray<StepDefinition>,
  ) {
    const ids = new Set(
      stepNodes(steps).flatMap(({ step }) => {
        const id = step.calculator?.exportTemplateId;
        return id === undefined ? [] : [id];
      }),
    );
    for (const id of ids)
      if (!(yield* files.claimForWorkflow(id, workflowId, actorId)))
        return yield* refuse("invalid_attachment");
  });

  const createWorkflow = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"createWorkflow">,
  ) {
    const steps = applyWorkflowEdits([], input.edits ?? [], []);
    if (steps === null) return yield* refuse("invalid_edit");
    if (!hasValidInputs(steps)) return yield* refuse("invalid_input");
    const workflow: Workflow = {
      id: generateId(),
      name: input.name,
      creatorUserId: actorId,
      editorUserIds: [],
      isArchived: false,
    };
    if (!(yield* scripts.validate(steps, workflow))) return yield* refuse("invalid_calculator");
    yield* requireAttachable(actorId, workflow, input.edits ?? [], steps);
    yield* workflows.save(workflow);
    yield* bindExportTemplates(actorId, workflow.id, steps);
    yield* workflows.versions.save({
      id: generateId(),
      workflowId: workflow.id,
      number: 1,
      revision: 0,
      isFrozen: false,
      steps,
    });
    yield* record("workflows.createWorkflow", actorId, { workflowId: workflow.id });
    return { workflowId: workflow.id };
  }, transaction);

  const renameWorkflow = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"renameWorkflow">,
  ) {
    const workflow = yield* loadEditable(actorId, input.workflowId);
    yield* workflows.save({ ...workflow, name: input.name });
    yield* record("workflows.renameWorkflow", actorId, { workflowId: workflow.id });
  }, transaction);

  const setWorkflowEditors = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setWorkflowEditors">,
  ) {
    const workflow = yield* loadEditable(actorId, input.workflowId);
    if (!canSetWorkflowEditors(yield* actorOf(actorId), workflow))
      return yield* refuse("not_workflow_editor");
    const editorUserIds = [...new Set(input.editorUserIds)];
    for (const id of editorUserIds) {
      if (!workflow.editorUserIds.includes(id)) yield* requireValidPerson(id);
    }
    yield* workflows.save({ ...workflow, editorUserIds });
    yield* record(
      "workflows.setWorkflowEditors",
      actorId,
      { workflowId: workflow.id },
      { editorUserIds },
    );
  }, transaction);

  const archiveWorkflow = Effect.fnUntraced(function* (actorId: string, workflowId: string) {
    const workflow = yield* loadEditable(actorId, workflowId);
    yield* workflows.save({ ...workflow, isArchived: true });
    yield* record("workflows.archiveWorkflow", actorId, { workflowId });
  }, transaction);

  /** Reading the newest version and writing its successor share the transaction with adoption. */
  const saveWorkflowDraft = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"saveWorkflowDraft">,
  ) {
    const read = yield* found(workflows.versions.get(input.versionId));
    const workflow = yield* loadEditable(actorId, read.workflowId);
    const versions = yield* versionsOf(workflow.id);
    const latest = versions.at(-1)!;
    if (latest.id !== read.id || latest.revision !== input.revision)
      return yield* refuse("stale_draft");
    const steps = applyWorkflowEdits(
      latest.steps,
      input.edits,
      versions.flatMap((version) => stepIds(version.steps)),
    );
    if (steps === null) return yield* refuse("invalid_edit");
    if (!hasValidInputs(steps)) return yield* refuse("invalid_input");
    if (!(yield* scripts.validate(steps, workflow))) return yield* refuse("invalid_calculator");
    yield* requireAttachable(actorId, workflow, input.edits, steps);
    yield* bindExportTemplates(actorId, workflow.id, steps);
    const saved: WorkflowVersion =
      latest.isFrozen && !isLayoutChangeOnly(latest.steps, steps)
        ? {
            id: generateId(),
            workflowId: workflow.id,
            number: latest.number + 1,
            revision: 0,
            isFrozen: false,
            steps,
          }
        : { ...latest, revision: latest.revision + 1, steps };
    yield* workflows.versions.save(saved);
    // Tickets use the current presentation of the same fields and calculator.
    const layouts = changedLayouts(latest.steps, steps);
    const presentation = changedCalculatorPresentation(latest.steps, steps);
    if (layouts.size > 0 || presentation.size > 0) {
      for (const version of versions) {
        if (version.id !== saved.id)
          yield* workflows.versions.save({
            ...version,
            steps: setCalculatorPresentation(setLayouts(version.steps, layouts), presentation),
          });
      }
      yield* tickets.publishChange();
    }
    yield* record(
      "workflows.saveWorkflowDraft",
      actorId,
      { workflowId: workflow.id },
      { versionId: saved.id, revision: saved.revision },
    );
  }, transaction);

  const createProject = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"createProject">,
  ) {
    const workflow = yield* found(workflows.get(input.workflowId));
    if (workflow.isArchived) {
      return yield* new WorkflowRefused({ reason: "workflow_archived" });
    }
    const project: Project = {
      id: generateId(),
      workflowId: workflow.id,
      workflowVersionId: null,
      name: input.name ?? workflow.name,
      adminUserIds: [actorId],
      defaultAssignees: {},
      slug: null,
      isArchived: false,
    };
    yield* projects.insert(project);
    yield* record("workflows.createProject", actorId, {
      workflowId: workflow.id,
      projectId: project.id,
    });
    return { projectId: project.id };
  }, transaction);

  const adoptWorkflowVersion = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"adoptWorkflowVersion">,
  ) {
    const project = yield* loadManaged(actorId, input.projectId);
    const version = yield* found(workflows.versions.get(input.versionId));
    if (version.workflowId !== project.workflowId) return yield* new NotFound();
    if (project.isArchived) return yield* refuse("project_archived");
    const workflow = yield* found(workflows.get(project.workflowId));
    if (workflow.isArchived) return yield* refuse("workflow_archived");
    if (version.revision !== input.revision) return yield* refuse("stale_draft");
    if (version.steps.length === 0) return yield* refuse("no_steps");
    if (!(yield* scripts.validate(version.steps, workflow)))
      return yield* refuse("invalid_calculator");
    // Checked in the adoption's own transaction, so no step is adopted without someone to do it.
    const members = yield* projects.members.listForProject(project.id);
    for (const step of version.steps) {
      const active = yield* Effect.filter(
        members.filter((member) => member.stepId === step.id),
        (member) => isActivePerson(member.userId),
      );
      if (active.length === 0) return yield* refuse("step_without_members");
    }
    if (!version.isFrozen) yield* workflows.versions.save({ ...version, isFrozen: true });
    yield* projects.update({ ...project, workflowVersionId: version.id });
    yield* record(
      "workflows.adoptWorkflowVersion",
      actorId,
      { workflowId: project.workflowId, projectId: project.id },
      { versionId: version.id },
    );
    yield* tickets.publishChange(project.id);
  }, transaction);

  const updateProject = Effect.fnUntraced(function* (
    actorId: string,
    { projectId, ...changes }: Payload<"updateProject">,
  ) {
    const project = yield* loadManaged(actorId, projectId);
    if (changes.stepHistoryAccess !== undefined) {
      const versions = yield* versionsOf(project.workflowId);
      if (
        changes.stepHistoryAccess.some(
          (entry) => !versions.some(({ steps }) => isPreviousStep(steps, entry)),
        )
      )
        return yield* refuse("invalid_step_history");
    }
    for (const assignee of Object.values(changes.defaultAssignees ?? {}))
      yield* requireValidPerson(assignee);
    const adminUserIds = [...new Set(changes.adminUserIds ?? project.adminUserIds)];
    for (const id of adminUserIds) {
      if (!project.adminUserIds.includes(id)) yield* requireValidPerson(id);
    }
    if (lastAdminRefusal(yield* Effect.filter(adminUserIds, isActivePerson)) !== null) {
      return yield* new WorkflowRefused({ reason: "last_admin" });
    }
    yield* projects.update({
      ...project,
      ...changes,
      adminUserIds,
    });
    yield* record(
      "workflows.updateProject",
      actorId,
      { projectId: project.id },
      { changed: Object.keys(changes) },
    );
    yield* tickets.publishChange(project.id);
  }, transaction);

  /** A step of any version of the project's workflow: membership outlives the versions. */
  const loadMembership = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"addStepMember">,
  ) {
    const project = yield* loadManaged(actorId, input.projectId);
    const versions = yield* versionsOf(project.workflowId);
    if (!versions.some((version) => version.steps.some((step) => step.id === input.stepId)))
      return yield* new NotFound();
    // `loadManaged` also finds a project by its slug: from here on, its id.
    return { ...input, projectId: project.id };
  });

  const addStepMember = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"addStepMember">,
  ) {
    const member = yield* loadMembership(actorId, input);
    if ((yield* activeActor(member.userId)) === null) return yield* refuse("invalid_people_ref");
    yield* projects.members.add(member);
    yield* record(
      "workflows.addStepMember",
      actorId,
      { projectId: member.projectId },
      { stepDefinitionId: member.stepId, userId: member.userId },
    );
    yield* tickets.publishChange(member.projectId);
  }, transaction);

  /** The steps of open tickets that keep `input.userId` a member of the step. */
  const stepAssignments = Effect.fnUntraced(function* (input: Payload<"removeStepMember">) {
    return (yield* tickets.listOpen(input.projectId)).flatMap((ticket) =>
      stepsAssignedUnder(ticket, input.stepId, input.userId).map((step) => ({ ticket, step })),
    );
  });

  const removeStepMember = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"removeStepMember">,
  ) {
    const member = yield* loadMembership(actorId, input);
    if ((yield* stepAssignments(member)).length > 0) return yield* refuse("member_assigned");
    yield* projects.members.remove(member);
    yield* record(
      "workflows.removeStepMember",
      actorId,
      { projectId: member.projectId },
      { stepDefinitionId: member.stepId, userId: member.userId },
    );
    yield* tickets.publishChange(member.projectId);
  }, transaction);

  const listStepAssignments = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"listStepAssignments">,
  ) {
    const member = yield* loadMembership(actorId, input);
    return yield* Effect.forEach(yield* stepAssignments(member), ({ ticket, step }) =>
      Effect.map(workOf(ticket), (work) => ({
        ticketTitle: ticket.title,
        stepId: step.id,
        stepName: nameOf(work, step),
      })),
    );
  });

  const archiveProject = Effect.fnUntraced(function* (actorId: string, projectId: string) {
    const project = yield* loadManaged(actorId, projectId);
    // Checked in the archive's own transaction, so an archived project never has an open ticket.
    if ((yield* tickets.listOpen(project.id)).length > 0) return yield* refuse("open_tickets");
    yield* projects.update({ ...project, isArchived: true });
    yield* record("workflows.archiveProject", actorId, { projectId: project.id });
    yield* tickets.publishChange(project.id);
  }, transaction);

  const startTicket = Effect.fnUntraced(function* (actorId: string, input: Payload<"startTicket">) {
    yield* requireChatProject(input.projectId);
    const project = yield* found(projects.get(input.projectId));
    const version = yield* adoptedOf(project);
    const refusal = ticketStartRefusal(yield* memberOf(actorId, project.id), project, version);
    const first = version?.steps[0];
    if (refusal !== null || version === null || first === undefined)
      return yield* refuse(refusal ?? "not_adopted");
    return yield* openTicket("workflows.startTicket", actorId, project, version, first, input);
  }, transaction);

  const openTicket = Effect.fnUntraced(function* (
    command: WorkflowRpc["_tag"],
    actorId: string,
    project: Project,
    version: WorkflowVersion,
    first: StepDefinition,
    input: Pick<Payload<"startTicket">, "title" | "description" | "values">,
  ) {
    const values = input.values ?? {};
    const provided = first.providedInputs.map(({ field }) => field);
    const problem = valuesProblem(provided, values);
    if (problem !== null)
      return yield* new WorkflowRefused({ reason: "invalid_field_value", detail: problem });
    if (!hasRequiredInputs(first, values)) return yield* refuse("required_input_missing");
    const at = yield* DateTime.now;
    const work: Work = {
      project,
      version,
      ticket: {
        id: generateId(),
        projectId: project.id,
        workflowVersionId: version.id,
        title: input.title,
        description: (input.description ?? "").trim(),
        status: { type: "open" },
        creatorUserId: actorId,
        steps: [],
        createdAt: at,
      },
    };
    yield* tickets.insert(work.ticket);
    const entered = yield* enterStep(work, first, null, null, actorId);
    for (const fieldKey of fileKeys(provided, values)) {
      const id = values[fieldKey];
      if (!isAttachmentId(id)) return yield* refuse("invalid_attachment");
      const claimed = yield* files.claimForStep({
        id,
        actor: actorId,
        stepId: entered.id,
        fieldKey,
      });
      if (claimed === null) return yield* new NotFound();
      if (claimed.sizeBytes === 0) return yield* refuse("invalid_attachment");
    }
    const step = { ...entered, values: { ...entered.values, ...values } };
    putStep(work, step);
    // Logged first, so the step's history starts with the ticket's creation.
    yield* record(command, actorId, targetOf(work, step));
    yield* startEnteredAutomations(work, step);
    yield* save(work);
    return { ticketId: work.ticket.id, stepId: step.id };
  });

  /**
   * Makes the support board on the first request, run by the organization's active admins, who are
   * also stored as its step's members so its settings show who runs it.
   */
  const supportBoard = Effect.fnUntraced(function* () {
    const existing = yield* projects.get(SUPPORT_BOARD.projectId);
    if (existing !== null) return existing;
    const admins = (yield* users.list).filter(
      (user) => user.role === "admin" && user.state === "active",
    );
    const creator = admins[0];
    if (creator === undefined) return yield* new NotFound();
    const version: WorkflowVersion = {
      id: generateId(),
      workflowId: SUPPORT_BOARD.workflowId,
      number: 1,
      revision: 0,
      isFrozen: true,
      steps: supportSteps,
    };
    yield* workflows.save({
      id: SUPPORT_BOARD.workflowId,
      name: SUPPORT_BOARD.name,
      creatorUserId: creator.id,
      editorUserIds: [],
      isArchived: false,
    });
    yield* workflows.versions.save(version);
    const project: Project = {
      id: SUPPORT_BOARD.projectId,
      workflowId: SUPPORT_BOARD.workflowId,
      workflowVersionId: version.id,
      name: SUPPORT_BOARD.name,
      adminUserIds: admins.map(({ id }) => id),
      defaultAssignees: { [SUPPORT_BOARD.stepId]: creator.id },
      slug: null,
      isArchived: false,
    };
    yield* projects.insert(project);
    for (const admin of admins)
      yield* projects.members.add({
        projectId: project.id,
        stepId: SUPPORT_BOARD.stepId,
        userId: admin.id,
      });
    return project;
  });

  const fileSupportRequest = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"fileSupportRequest">,
  ) {
    const rows = (input.attachmentIds ?? []).map((id) => ({ rowId: generateId(), id }));
    const values: Record<string, string | ReadonlyArray<string>> = {
      [SUPPORT_BOARD.pageField]: input.url,
      ...(rows.length === 0
        ? {}
        : { [SUPPORT_BOARD.attachmentsField]: rows.map((row) => row.rowId) }),
      ...Object.fromEntries(
        rows.map((row) => [
          `${SUPPORT_BOARD.attachmentsField}.${row.rowId}.${SUPPORT_BOARD.attachmentFileField}`,
          row.id,
        ]),
      ),
    };
    if (input.stepId !== undefined) {
      const ticket = yield* found(tickets.getByStepId(input.stepId));
      const view = yield* getStep(actorId, ticket.id, input.stepId);
      const bytes = new TextEncoder().encode(
        yield* Effect.orDie(Schema.encodeEffect(Schema.fromJsonString(StepView))(view)),
      );
      const file = yield* files
        .upload(
          {
            type: "file",
            name: "step.json",
            mimeType: "application/json",
            sizeBytes: bytes.byteLength,
          },
          actorId,
          Stream.succeed(bytes),
        )
        .pipe(Effect.mapError(() => refuse("invalid_attachment")));
      values[SUPPORT_BOARD.stepField] = file.id;
    }
    return yield* transaction(
      Effect.gen(function* () {
        const project = yield* supportBoard();
        const version = yield* adoptedOf(project);
        const first = version?.steps[0];
        if (version === null || first === undefined) return yield* refuse("not_adopted");
        return yield* openTicket("workflows.fileSupportRequest", actorId, project, version, first, {
          title: supportRequestTitle(input.problem),
          description: input.problem,
          values,
        });
      }),
    );
  });

  const cancelTicket = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"cancelTicket">,
  ) {
    const work = yield* loadTicket(input.ticketId);
    // Cancelling manages the ticket without reading it; no membership or other role allows it.
    if (!isProjectAdmin(yield* actorOf(actorId), work.project))
      return yield* refuse("not_project_admin");
    yield* requireOpen(work);
    const reason = input.reason?.trim();
    for (const step of work.ticket.steps) yield* stopStepRuns(work, step);
    work.ticket = {
      ...work.ticket,
      status: reason ? { type: "cancelled", reason } : { type: "cancelled" },
    };
    yield* save(work);
    // Recorded on the step the ticket stopped in, whose history then ends with it.
    yield* record(
      "workflows.cancelTicket",
      actorId,
      targetOf(work, occupiedStep(work.ticket) ?? undefined),
    );
  }, transaction);

  type RecordInterests = Map<string, Set<string>>;

  /** The step view as it is sent: without its ticket's steps. */
  const sentStepView = <V extends { readonly ticket: Ticket }>(view: V) => ({
    ...view,
    ticket: { ...view.ticket, steps: [] },
  });

  const readStep = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    const { work } = yield* loadStepFor(stepId);
    return yield* getStep(actorId, work.ticket.id, stepId);
  }, transaction);

  /** The step a request reaches when it comes from a conversation held on that step. */
  const loadStepChatStep = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    const origin = yield* chatOrigin;
    if (origin?.kind !== "conversation" || origin.stepId !== stepId)
      return yield* new AccessDenied({
        message: "Only a chat held on the step changes its scripts.",
      });
    const { work, step } = yield* loadStepFor(stepId);
    yield* requireSees(work, step, actorId);
    return { work, step };
  });
  /** The agents holding the step's calculation and file export scripts, with what each does. */
  const stepScriptAgents = Effect.fnUntraced(function* (work: Work, step: Step) {
    const calculator = definitionOf(work, step).calculator;
    const bindings: ReadonlyArray<readonly [string | undefined, "calculation" | "export"]> =
      calculator === undefined
        ? []
        : [
            [calculator.kind === "script" ? calculator.id : undefined, "calculation"],
            [
              calculator.exportAutomationId ??
                (calculator.kind === "script" ? calculator.id : undefined),
              "export",
            ],
          ];
    const found = new Map<string, { agent: Agent; uses: Array<"calculation" | "export"> }>();
    for (const [automationId, use] of bindings) {
      if (automationId === undefined || !isAutomationId(automationId)) continue;
      const automation = yield* automations.get(automationId);
      const agent = automation === null ? null : yield* agents.get(automation.agentId);
      if (agent === null) continue;
      const isUsed =
        use === "calculation"
          ? readScriptCalculator(agent.files) !== null
          : readScriptExport(agent.files) !== null;
      if (!isUsed) continue;
      const entry = found.get(agent.id) ?? { agent, uses: [] };
      entry.uses.push(use);
      found.set(agent.id, entry);
    }
    return [...found.values()];
  });
  const getStepScripts = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    const { work, step } = yield* loadStepChatStep(actorId, stepId);
    return {
      scripts: (yield* stepScriptAgents(work, step)).map(({ agent, uses }) => ({
        agentId: agent.id,
        name: agent.name,
        uses,
        files: agent.files,
      })),
    };
  }, transaction);
  const editStepScript = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"editStepScript">,
  ) {
    const { work, step } = yield* loadStepChatStep(actorId, input.stepId);
    const held = (yield* stepScriptAgents(work, step)).find(
      ({ agent }) => agent.id === input.agentId,
    );
    const refuse = (detail: string) =>
      Effect.fail(new WorkflowRefused({ reason: "invalid_script_edit", detail }));
    if (held === undefined)
      return yield* refuse("That agent holds none of this step's scripts: get_scripts lists them.");
    const before = held.agent.files[input.path];
    if (before === undefined)
      return yield* refuse(`${input.path} is not one of its files: get_scripts lists them.`);
    let content = before;
    for (const [index, { oldText, newText }] of input.edits.entries()) {
      const count = content.split(oldText).length - 1;
      if (count !== 1)
        return yield* refuse(
          `Edit ${index + 1}: oldText occurs ${count} times in ${input.path}; give text that occurs exactly once.`,
        );
      content = content.replace(oldText, () => newText);
    }
    const files = { ...held.agent.files, [input.path]: content };
    if (
      (held.uses.includes("calculation") && readScriptCalculator(files) === null) ||
      (held.uses.includes("export") && readScriptExport(files) === null)
    )
      return yield* refuse(`After this change ${input.path} no longer describes a valid script.`);
    yield* agents
      .save({ ...held.agent, files, updatedAt: yield* DateTime.now })
      .pipe(Effect.catchTags({ AgentRefused: () => refuse("The agent couldn't be saved.") }));
    yield* record("workflows.editStepScript", actorId, targetOf(work, step), {
      agentId: held.agent.id,
      path: input.path,
    });
    // Every ticket calculating with the script reads its result again.
    yield* scripts.schedule(work.ticket.id, work.version.steps);
    yield* tickets.publishChange();
  }, transaction);

  const readStepFields = Effect.fnUntraced(function* (
    actorId: string,
    query: Payload<"getStepFields">,
  ) {
    const { work, step } = yield* loadStepFor(query.stepId);
    yield* requireSees(work, step, actorId);
    const definition = definitionOf(work, step);
    const inputFields = stepInputFields(work.version.steps, work.ticket, definition);
    const inputs = yield* Effect.forEach(inputFields, ({ source, field }) => {
      const selection = query.inputs?.find(
        ({ key, sourceStepId }) =>
          key === field.id &&
          (sourceStepId === undefined || sourceStepId === source.stepDefinitionId),
      );
      return selection === undefined
        ? Effect.succeed(null)
        : Effect.map(readFieldValue(field, source.values, field.id, selection), (value) => ({
            ...describeField(field),
            sourceStepId: source.stepDefinitionId,
            value,
          }));
    });
    const fields = yield* Effect.forEach(definition.fields, (field) => {
      const selection = query.fields?.find(({ key }) => key === field.id);
      const comparisonSources =
        selection && field.type === "records" && field.comparisonCriteria
          ? getComparisonSources(field.comparisonCriteria, inputFields)
          : undefined;
      return selection === undefined
        ? Effect.succeed(null)
        : Effect.map(readFieldValue(field, step.values, field.id, selection), (value) => ({
            ...describeField(field),
            ...(comparisonSources ? { comparisonSources } : {}),
            value,
          }));
    });
    const selected = fields.filter((field) => field !== null);
    const detailed = new Set(
      (query.fields ?? [])
        .filter((selection) => selection.includeProposalDetails === true)
        .map((selection) => selection.key),
    );
    return {
      inputs: inputs.filter((input) => input !== null),
      fields: selected,
      proposals: (step.proposals ?? []).flatMap((proposal) => {
        const matched = selected.find(
          ({ key }) => key === proposal.fieldKey || proposal.fieldKey.startsWith(`${key}.`),
        );
        if (matched === undefined) return [];
        const compact = {
          fieldKey: proposal.fieldKey,
          value: proposal.value,
          isDiscarded: proposal.isDiscarded,
        };
        if (!detailed.has(matched.key)) return [compact];
        return [
          {
            ...compact,
            id: proposal.id,
            whyYes: proposal.whyYes,
            whyNo: proposal.whyNo,
            ...(proposal.score === undefined ? {} : { score: proposal.score }),
            ...(getProposalSourceKeys(proposal).length === 0
              ? {}
              : { sourceRecordKeys: getProposalSourceKeys(proposal) }),
            ...(proposal.comparison === undefined ? {} : { comparison: proposal.comparison }),
          },
        ];
      }),
    };
  });

  const stepContents = Effect.fnUntraced(function* (work: Work, step: Step) {
    const definition = definitionOf(work, step);
    const inputs = stepInputFields(work.version.steps, work.ticket, definition);
    const comparisonSources = Object.fromEntries(
      definition.fields.flatMap((field) => {
        if (field.type !== "records" || !field.comparisonCriteria) return [];
        const sources = getComparisonSources(field.comparisonCriteria, inputs);
        return sources ? [[field.id, sources] as const] : [];
      }),
    );
    const [builtInputs, fields, stepFiles] = yield* Effect.all(
      [
        buildInputs(work, step, true),
        buildStepFieldViews(work, withOpenCandidates(work.version.steps, step)),
        files.forStep(step.id),
      ],
      { concurrency: "unbounded" },
    );
    return {
      definition,
      assignee: step.assignee,
      comparisonSources,
      ...builtInputs,
      // Candidates a later step takes unreviewed fill their field, here as for the steps after.
      fields,
      recordReviews: recordReviewsOf(definition.fields, step),
      subSteps: childSteps(work.ticket, work.version.steps, step).map((child) => ({
        ...child,
        name: nameOf(work, child),
      })),
      files: stepFiles.filter((file) => file.fieldKey !== null).map(toFile),
    } satisfies StepSnapshot;
  });

  const canBrowseHistory = (work: Work, access: TicketAccess, step: Step) =>
    canReadStepHistory(access, work.project, work.version, work.ticket, step);

  const observeRecords = (interests: RecordInterests) => (notify: () => void) =>
    collectionRecords.observeChanges((collectionId, key) => {
      if (interests.get(collectionId)?.has(key)) notify();
    });

  const getStep = Effect.fnUntraced(function* (
    actorId: string,
    ticketId: string,
    stepId: string,
    interests?: RecordInterests,
    loadedTicket?: Ticket,
    loadedActor?: Effect.Success<ReturnType<typeof activeActor>>,
  ) {
    const actorEffect =
      loadedActor === undefined ? activeActor(actorId) : Effect.succeed(loadedActor);
    let work: Work;
    let actor: Effect.Success<ReturnType<typeof activeActor>>;
    let memberSteps: Set<string>;
    if (loadedTicket !== undefined) {
      const [loadedWork, resolvedActor, stepIds] = yield* Effect.all(
        [
          workOf(loadedTicket),
          actorEffect,
          projects.members.stepIdsOf(loadedTicket.projectId, actorId),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.withSpan("perf.ticketAndActor"));
      work = loadedWork;
      actor = resolvedActor;
      memberSteps = actor !== null ? new Set(stepIds) : new Set<string>();
    } else {
      const [loadedWork, resolvedActor] = yield* Effect.all([loadTicket(ticketId), actorEffect], {
        concurrency: "unbounded",
      }).pipe(Effect.withSpan("perf.ticketAndActor"));
      work = loadedWork;
      actor = resolvedActor;
      memberSteps =
        actor !== null
          ? new Set(
              yield* projects.members
                .stepIdsOf(work.project.id, actorId)
                .pipe(Effect.withSpan("perf.memberSteps")),
            )
          : new Set<string>();
    }
    const step = stepIn(work, stepId);
    const access = ticketAccess(memberSteps, work.version, work.ticket);
    if (step === null || access === null) return yield* new NotFound();
    const canSee = canSeeStep(access, work.ticket, step);
    // People and agents read a step alike: a done one through the project's history access too.
    if (!canSee && !canBrowseHistory(work, access, step)) return yield* new NotFound();
    const parents = ancestorSteps(work.ticket, step).toReversed();
    const root = parents[0] ?? step;
    const isOpen = work.ticket.status.type === "open";
    const isCompleted = step.status.type === "completed";
    const stepDef = definitionOf(work, step);
    const canReadLive = canSee && isOpen && step.status.type !== "completed";
    const calculated = stepDef.calculator;
    const scriptFields = calculated?.kind === "script" ? Object.values(calculated.outputs) : [];
    const attachedAutomations = stepDef.automationIds;
    const forwarded = isCompleted
      ? new Set<string>()
      : forwardedFieldIds(work.version.steps, step.stepDefinitionId);
    const visibleProposals = isCompleted
      ? []
      : (step.proposals ?? []).filter(({ fieldKey }) => !forwarded.has(fieldKey));
    const navSteps = work.ticket.steps.filter(
      (other) =>
        other.parentStepId === null &&
        (canSeeStep(access, work.ticket, other) || canBrowseHistory(work, access, other)),
    );
    const otherRootSteps =
      access.type === "all"
        ? work.ticket.steps.filter((other) => other.parentStepId === null)
        : [root];

    interests?.clear();

    const {
      snapshot,
      liveContents,
      runningStepIds,
      historyWithAutomations,
      review,
      associationFields,
      fileExport,
      comments,
      otherSteps,
      assignableUserIds,
      proposals,
      stepAutomationRuns,
      liveAutomationIds,
      attachedCharts,
    } = yield* Effect.all(
      {
        snapshot: (isCompleted ? tickets.completedSteps.get(step.id) : Effect.succeed(null)).pipe(
          Effect.withSpan("perf.snapshot"),
        ),
        liveContents: (isCompleted ? Effect.succeed(null) : stepContents(work, step)).pipe(
          Effect.withSpan("perf.liveContents"),
        ),
        runningStepIds: (navSteps.some((other) => other.status.type === "working")
          ? Effect.all(
              [
                chatRepository.origins.runningStepIds(work.ticket.id),
                chartRunRepository.listStepIdsWithOpenRun(work.ticket.id),
              ],
              { concurrency: "unbounded" },
            ).pipe(Effect.map(([inChats, ofCharts]) => new Set([...inChats, ...ofCharts])))
          : Effect.succeed(new Set<string>())
        ).pipe(Effect.withSpan("perf.runningStepIds")),
        historyWithAutomations: commandLog.listForStep(work.ticket.id, step.id).pipe(
          Effect.flatMap((history) => {
            const ids = [
              ...new Set(
                history.flatMap(({ details }) =>
                  typeof details.automationId === "string" ? [details.automationId] : [],
                ),
              ),
            ];
            return Effect.all([automations.listByIds(ids), chartAutomations.listByIds(ids)], {
              concurrency: "unbounded",
            }).pipe(Effect.map((found) => ({ history, historyAutomations: found.flat() })));
          }),
          Effect.withSpan("perf.history"),
        ),
        review: (canReadLive && calculated?.kind === "script" && calculated.review
          ? Effect.all(
              [
                scripts.readReview(work.ticket, stepDef, step, work.version),
                scripts.readItems(work.ticket, stepDef, step, work.version),
              ],
              { concurrency: "unbounded" },
            ).pipe(
              Effect.map(([result, items]) => ({
                outputFields: Object.values(calculated.outputs),
                labels: calculated.labels ?? {},
                result,
                ...(items === null ? {} : { items: items.view }),
              })),
            )
          : Effect.void
        ).pipe(Effect.withSpan("perf.review")),
        associationFields: (canReadLive
          ? readAssociationFields(work, step, interests)
          : Effect.succeed({})
        ).pipe(Effect.withSpan("perf.associationFields")),
        fileExport: (canReadLive && calculated?.exportTemplateId !== undefined
          ? workflows
              .get(work.version.workflowId)
              .pipe(
                Effect.flatMap((exportWorkflow) =>
                  exportWorkflow === null
                    ? Effect.void
                    : scripts.exportView(exportWorkflow, stepDef),
                ),
              )
          : Effect.void
        ).pipe(Effect.withSpan("perf.fileExport")),
        comments: tickets.comments(step.id).pipe(Effect.withSpan("perf.comments")),
        // With more than one step to switch between, each opens on its own page: the others go
        // without their fields here.
        otherSteps: Effect.forEach(
          otherRootSteps,
          (other) =>
            (other.id === root.id || navSteps.length > 1
              ? Effect.succeed([])
              : buildStepFieldViews(work, other)
            ).pipe(
              Effect.map((fields) => ({
                step: other,
                name: nameOf(work, other),
                fields,
              })),
            ),
          { concurrency: "unbounded" },
        ).pipe(Effect.withSpan("perf.otherSteps")),
        assignableUserIds: (isCompleted
          ? Effect.succeed([] as ReadonlyArray<string>)
          : projects.members.activeStepUserIds(work.project.id, root.stepDefinitionId)
        ).pipe(Effect.withSpan("perf.assignableUserIds")),
        proposals: Effect.gen(function* () {
          if (visibleProposals.length === 0) return [];
          const keysByCollection = new Map<string, Set<string>>();
          const proposalRefs = visibleProposals.map((proposal) => {
            const resolved = resolveFieldPath(stepDef.fields, proposal.fieldKey);
            if (
              typeof resolved === "string" ||
              resolved.field.type !== "records" ||
              typeof proposal.value !== "string"
            ) {
              return null;
            }
            const cid = resolved.field.collectionId;
            const keys = keysByCollection.get(cid) ?? new Set<string>();
            keys.add(proposal.value);
            keysByCollection.set(cid, keys);
            return { collectionId: cid, key: proposal.value };
          });
          const loadedByCollection = new Map(
            yield* Effect.forEach(
              [...keysByCollection],
              ([collectionId, keys]) =>
                Effect.all(
                  [
                    collections.get(collectionId),
                    collectionRecords.listByKeys(collectionId, [...keys]),
                  ],
                  { concurrency: "unbounded" },
                ).pipe(
                  Effect.flatMap(([collection, records]) =>
                    collection === null
                      ? Effect.succeed([collectionId, new Map()] as const)
                      : recordViews(records, collection.fields).pipe(
                          Effect.map(
                            (views) =>
                              [
                                collectionId,
                                new Map(views.map((view) => [view.key, view])),
                              ] as const,
                          ),
                        ),
                  ),
                ),
              { concurrency: "unbounded" },
            ),
          );
          return visibleProposals.map((proposal, index) => {
            const ref = proposalRefs[index];
            const record =
              ref === null || ref === undefined
                ? null
                : (loadedByCollection.get(ref.collectionId)?.get(ref.key) ?? null);
            return { ...proposal, record };
          });
        }).pipe(Effect.withSpan("perf.proposals")),
        stepAutomationRuns: stepRuns(work, step).pipe(Effect.withSpan("perf.stepRuns")),
        liveAutomationIds: automations
          .listLiveIds(attachedAutomations)
          .pipe(Effect.withSpan("perf.liveAutomationIds")),
        attachedCharts: chartAutomations
          .listByIds(attachedAutomations)
          .pipe(Effect.withSpan("perf.attachedCharts")),
      },
      { concurrency: "unbounded" },
    );

    const { assignee, ...contents } = snapshot ?? liveContents ?? (yield* stepContents(work, step));
    const stepNavigation = navSteps.map((other) => ({
      id: other.id,
      name: nameOf(work, other),
      status: other.status.type,
      isAutomationRunning: other.status.type === "working" && runningStepIds.has(other.id),
    }));
    const { history, historyAutomations } = historyWithAutomations;
    const isRunnable = isOpen && isActionable(step);
    const liveAutomationSet = new Set<StepAutomationId>([
      ...liveAutomationIds,
      ...attachedCharts.flatMap(({ id, isArchived }) => (isArchived ? [] : [id])),
    ]);
    return {
      ...contents,
      // Comments go on after the step is done, so they are never part of its snapshot.
      comments,
      ...(fileExport === undefined ? {} : { fileExport }),
      ...(Object.keys(associationFields).length === 0 ? {} : { associationFields }),
      fields: contents.fields.map((field) =>
        scriptFields.includes(field.key) ? { ...field, isReadOnly: true } : field,
      ),
      ...(review === undefined ? {} : { calculatedReview: review }),
      ticket: work.ticket,
      projectName: work.project.name,
      stepNavigation,
      ...(isCompleted
        ? { completedStep: snapshot === null ? ("legacy" as const) : ("snapshot" as const) }
        : {}),
      otherSteps,
      assignableUserIds,
      history: history.map(({ details, ...entry }) => {
        const automation = historyAutomations.find(({ id }) => id === details.automationId);
        return {
          ...entry,
          fieldKey: typeof details.fieldKey === "string" ? details.fieldKey : null,
          isAutomatic: details.isAutomatic === true,
          automation:
            automation === undefined ? null : { id: automation.id, title: automation.title },
        };
      }),
      canCancelTicket:
        !isCompleted &&
        isOpen &&
        isProjectAdmin({ id: actorId, isOrgAdmin: actor?.role === "admin" }, work.project),
      step: { ...step, assignee },
      parents: parents.map((parent) => ({ id: parent.id, name: nameOf(work, parent) })),
      // Candidates a later step's calculation takes go on unreviewed: nobody approves them here.
      proposals,
      // A completed step read through history access lists its runs, without running any.
      automations: attachedAutomations.map((id): StepAutomationView => {
        const canRun = isRunnable && liveAutomationSet.has(id);
        const listActions = (hasRun: boolean, isRunning: boolean) => ({
          runLabel: canRun ? (hasRun ? ("Run again" as const) : ("Run" as const)) : null,
          canStop: canRun && isRunning,
        });
        const chart = attachedCharts.find((chart) => chart.id === id);
        if (chart !== undefined) {
          const runs = stepAutomationRuns.ofCharts
            .filter(({ automationId }) => automationId === id)
            .toReversed();
          const [latest] = runs;
          const isRunning = latest !== undefined && !isRunOver(latest);
          return {
            kind: "statechart",
            id: chart.id,
            runs,
            ...listActions(runs.length > 0, isRunning),
          };
        }
        // A step's runs are all started on it.
        const runs = stepAutomationRuns.inChats
          .flatMap(({ trigger, ...run }) =>
            trigger.type === "step" && trigger.automationId === id
              ? [
                  {
                    ...run,
                    ranBy: trigger.startedByActorId,
                    isAutomatic: trigger.isAutomatic,
                    phase: trigger.phase ?? 1,
                  },
                ]
              : [],
          )
          .toReversed();
        return {
          kind: "agent",
          id: AutomationId.make(id),
          runs,
          ...listActions(runs.length > 0, runs[0]?.status === "running"),
          isMentionable:
            liveAutomationSet.has(id) &&
            automationTriggerOf(work.project, step.stepDefinitionId, id) === "mention",
        };
      }),
    };
  });

  /** Refused unless the collection `field` links holds each of `keys`, and `actorId` reads it. */
  const requireRecords = Effect.fnUntraced(function* (
    actorId: string,
    field: Extract<Field, { type: "records" }>,
    keys: ReadonlyArray<string>,
  ) {
    yield* collectionAccess.requireReadable(actorId, field.collectionId);
    for (const key of keys) {
      if ((yield* collectionRecords.get(field.collectionId, key)) === null)
        return yield* new WorkflowRefused({
          reason: "invalid_field_value",
          detail: `Collection ${field.collectionId} has no record ${key}: save it with the collection tools first.`,
        });
    }
  });

  const getAssociationSource = (work: Work, step: Step, fieldKey: string) => {
    const definition = definitionOf(work, step);
    const target = definition.fields.find(({ id }) => id === fieldKey);
    if (target?.type !== "records") return null;
    const mapping = target.recordAssociationSource;
    if (mapping === undefined) return null;
    const input = stepInputFields(work.version.steps, work.ticket, definition).find(
      ({ source, field }) =>
        source.stepDefinitionId === mapping.stepId && field.id === mapping.fieldId,
    );
    return input?.field.type === "records"
      ? { field: input.field, keys: recordKeys(input.source.values[input.field.id]) }
      : null;
  };

  const readAssociationFields = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    interests?: RecordInterests,
  ) {
    const fields = yield* Effect.forEach(
      definitionOf(work, step).fields,
      Effect.fnUntraced(function* (field) {
        const source = getAssociationSource(work, step, field.id);
        if (source === null) return [];
        const collectionId = source.field.collectionId;
        const collection = yield* collections.get(collectionId);
        if (collection === null) return [];
        const title = resolveRecordDisplay(collection).title?.id;
        const records = yield* collectionRecords.listByKeys(collectionId, source.keys);
        interests?.set(
          collectionId,
          new Set([...(interests.get(collectionId) ?? []), ...source.keys]),
        );
        const labels = new Map(
          records.map((record) => {
            const value = title === undefined ? undefined : record.values[title];
            const label =
              typeof value === "string" && value.trim()
                ? value
                : typeof value === "number"
                  ? String(value)
                  : record.key;
            return [record.key, label] as const;
          }),
        );
        return [
          [field.id, source.keys.map((key) => ({ key, label: labels.get(key) ?? key }))] as const,
        ];
      }),
      { concurrency: "unbounded" },
    );
    return Object.fromEntries(fields.flat());
  });

  const checkRecordAssociation = (source: ReadonlyArray<string>, selected: ReadonlyArray<string>) =>
    selected.length > 0 && selected.every((key) => source.includes(key));

  const guardCalculatedField = (work: Work, step: Step, fieldKey: string) => {
    const binding = definitionOf(work, step).calculator;
    return binding !== undefined && Object.values(binding.outputs).includes(fieldKey.split(".")[0]!)
      ? Effect.fail(refuse("calculated_field"))
      : Effect.void;
  };

  /** Puts `value` in the field at `fieldKey` of `step`, once it fits; `save` keeps it. */
  const writeField = Effect.fnUntraced(function* (
    actorId: string,
    work: Work,
    step: Step,
    field: Field,
    fieldKey: string,
    input: Schema.Json,
  ) {
    yield* guardCalculatedField(work, step, fieldKey);
    const blank =
      (typeof input === "string" && input.trim() === "") ||
      (Array.isArray(input) && input.length === 0);
    const value = blank ? null : input;
    let values = step.values;
    const problem =
      field.type === "file"
        ? `${fieldKey} is a file field: attach a file with this field's key instead.`
        : value !== null || field.type === "group"
          ? fieldValueProblem(field, fieldKey, value ?? [])
          : null;
    if (problem !== null)
      return yield* new WorkflowRefused({ reason: "invalid_field_value", detail: problem });
    if (field.type === "records") {
      const keys = recordKeys(value);
      yield* requireRecords(actorId, field, keys);
      step = retainRecordAssociations(step, fieldKey, keys);
    }
    if (field.type === "group") {
      const before = rowIds(step.values[fieldKey]);
      const added = rowIds(value).filter((rowId) => !before.includes(rowId));
      values = {
        ...(yield* withoutRemovedRows(step, fieldKey, rowIds(value))),
        ...Object.fromEntries(
          added.flatMap((rowId) =>
            Object.entries(defaultValues(field.fields, `${fieldKey}.${rowId}`)),
          ),
        ),
      };
    }
    const others = Object.fromEntries(Object.entries(values).filter(([key]) => key !== fieldKey));
    putStep(
      work,
      withEditedStepValues(
        definitionOf(work, step).fields,
        step,
        value === null ? others : { ...others, [fieldKey]: value },
      ),
    );
  });

  const setStepField = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setStepField">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireWorkingStep(work, step);
    yield* guardCalculatedField(work, step, input.fieldKey);
    const field = yield* resolveField(work, step, input.fieldKey);
    if (isReviewedField(field) && (yield* agents.get(actorId)) !== null)
      return yield* new WorkflowRefused({ reason: "field_reviewed" });
    let associated = step;
    const allowed = getAssociationSource(work, step, input.fieldKey)?.keys;
    if (allowed !== undefined && field.type === "records") {
      const existing = recordKeys(step.values[input.fieldKey]);
      const added = recordKeys(input.value).filter((key) => !existing.includes(key));
      if (added.length > 0) {
        const selected = input.sourceRecordKeys ?? (allowed.length === 1 ? allowed : []);
        if (added.length !== 1 || !checkRecordAssociation(allowed, selected))
          return yield* new WorkflowRefused({
            reason: "invalid_field_value",
            detail: "Choose source records for each linked record.",
          });
        associated = withRecordAssociation(step, input.fieldKey, added[0]!, selected);
      }
    }
    yield* writeField(actorId, work, associated, field, input.fieldKey, input.value);
    yield* save(work);
    yield* record("workflows.setStepField", actorId, targetOf(work, step), {
      fieldKey: input.fieldKey,
    });
  }, transaction);

  const setRecordAssociation = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setRecordAssociation">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(step);
    const field = yield* resolveField(work, step, input.fieldKey);
    const allowed = getAssociationSource(work, step, input.fieldKey)?.keys;
    if (
      field.type !== "records" ||
      allowed === undefined ||
      !checkRecordAssociation(allowed, input.sourceRecordKeys)
    )
      return yield* new WorkflowRefused({
        reason: "invalid_field_value",
        detail: "Choose source records linked to this ticket.",
      });
    const existing = recordKeys(step.values[input.fieldKey]);
    const associated = withRecordAssociation(
      {
        ...step,
        ...(step.proposals === undefined
          ? {}
          : {
              proposals: step.proposals.filter(
                (proposal) =>
                  proposal.isDiscarded ||
                  proposal.fieldKey !== input.fieldKey ||
                  proposal.value !== input.recordKey,
              ),
            }),
      },
      input.fieldKey,
      input.recordKey,
      input.sourceRecordKeys,
    );
    yield* writeField(actorId, work, associated, field, input.fieldKey, [
      ...new Set([...existing, input.recordKey]),
    ]);
    yield* save(work);
    yield* record("workflows.setRecordAssociation", actorId, targetOf(work, step), {
      fieldKey: input.fieldKey,
      recordKey: input.recordKey,
      sourceRecordKeys: input.sourceRecordKeys,
    });
  }, transaction);

  const removeAssociatedRecord = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"removeAssociatedRecord">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(step);
    const field = yield* resolveField(work, step, input.fieldKey);
    if (field.type !== "records" || getAssociationSource(work, step, input.fieldKey) === null)
      return yield* refuse("invalid_field_value");
    yield* writeField(
      actorId,
      work,
      step,
      field,
      input.fieldKey,
      recordKeys(step.values[input.fieldKey]).filter((key) => key !== input.recordKey),
    );
    yield* save(work);
    yield* record("workflows.removeAssociatedRecord", actorId, targetOf(work, step), {
      fieldKey: input.fieldKey,
      recordKey: input.recordKey,
    });
  }, transaction);

  const proposeStepField = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"proposeStepField">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireWorkingStep(work, step);
    yield* guardCalculatedField(work, step, input.fieldKey);
    const field = yield* resolveField(work, step, input.fieldKey);
    const inputs = stepInputFields(work.version.steps, work.ticket, definitionOf(work, step));
    const allowed =
      getAssociationSource(work, step, input.fieldKey)?.keys ??
      (field.type === "records" && field.comparisonCriteria
        ? (getComparisonSources(field.comparisonCriteria, inputs)?.records.map(
            ({ recordKey }) => recordKey,
          ) ?? [])
        : inputs.flatMap(({ source, field }) =>
            field.type === "records" ? recordKeys(source.values[field.id]) : [],
          ));
    if (
      input.sourceRecordKeys !== undefined &&
      (field.type !== "records" ||
        !checkRecordAssociation(allowed, input.sourceRecordKeys) ||
        (input.comparison !== undefined &&
          !input.sourceRecordKeys.includes(input.comparison.sourceRecordKey)))
    )
      return yield* new WorkflowRefused({
        reason: "invalid_proposal",
        detail:
          "Choose keys from the step's source records, including the one used in the comparison.",
      });
    const refusal =
      proposalRefusal(step, field, input.fieldKey, input.value) ??
      getComparisonRefusal(field, inputs, input.comparison);

    if (refusal !== null)
      return yield* new WorkflowRefused({ reason: "invalid_proposal", detail: refusal });
    if (field.type === "records") yield* requireRecords(actorId, field, [input.value as string]);
    else {
      const problem = fieldValueProblem(field, input.fieldKey, input.value);
      if (problem !== null)
        return yield* new WorkflowRefused({ reason: "invalid_field_value", detail: problem });
    }
    const { stepId: _, ...proposed } = input;
    putStep(work, {
      ...step,
      proposals: [
        ...(step.proposals ?? []),
        {
          ...proposed,
          id: generateId(),
          author: actorId,
          isDiscarded: false,
          createdAt: yield* DateTime.now,
        },
      ],
    });
    yield* save(work);
    yield* record("workflows.proposeStepField", actorId, targetOf(work, step), {
      fieldKey: input.fieldKey,
    });
  }, transaction);

  /** What only a person does on a step; an agent prepares it and says what is left. */
  const requirePerson = Effect.fnUntraced(function* (actorId: string, message: string) {
    if ((yield* agents.get(actorId)) !== null) return yield* new AccessDenied({ message });
  });
  const PEOPLE_REVIEW =
    "A person approves or discards proposals: say in a step comment what is left for them to review.";
  /** A member's open proposal on a step they work on, and the field it is for. */
  const loadProposal = Effect.fnUntraced(function* (actorId: string, stepId: string, id: string) {
    yield* requirePerson(actorId, PEOPLE_REVIEW);
    const { work, step } = yield* loadForCommand(actorId, stepId);
    yield* requireActionable(step);
    const proposal = step.proposals?.find((each) => each.id === id && !each.isDiscarded);
    if (proposal === undefined) return yield* new NotFound();
    const field = yield* resolveField(work, step, proposal.fieldKey);
    return { work, step, proposal, field };
  });

  const approveProposal = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"approveProposal">,
  ) {
    const { work, step, proposal, field } = yield* loadProposal(
      actorId,
      input.stepId,
      input.proposalId,
    );
    const reviewed = withReviewedProposals(step, field, proposal.fieldKey, {
      approveIds: [proposal.id],
      discardIds: [],
    });
    if (typeof reviewed === "string")
      return yield* new WorkflowRefused({ reason: "invalid_proposal", detail: reviewed });
    yield* writeField(
      actorId,
      work,
      reviewed.step,
      field,
      proposal.fieldKey,
      reviewed.approvedValue!,
    );
    yield* save(work);
    yield* record("workflows.approveProposal", actorId, targetOf(work, step), {
      fieldKey: proposal.fieldKey,
    });
  }, transaction);

  const discardProposal = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"discardProposal">,
  ) {
    const { work, step, proposal } = yield* loadProposal(actorId, input.stepId, input.proposalId);
    putStep(work, {
      ...step,
      proposals: step.proposals!.map((each) =>
        each.id === proposal.id ? { ...each, isDiscarded: true } : each,
      ),
    });
    yield* save(work);
    yield* record("workflows.discardProposal", actorId, targetOf(work, step), {
      fieldKey: proposal.fieldKey,
    });
  }, transaction);

  const reviewProposals = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"reviewProposals">,
  ) {
    yield* requirePerson(actorId, PEOPLE_REVIEW);
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(step);
    const field = yield* resolveField(work, step, input.fieldKey);
    const reviewed = withReviewedProposals(step, field, input.fieldKey, {
      approveIds: input.approveIds,
      discardIds: input.discardIds,
    });
    if (typeof reviewed === "string")
      return yield* new WorkflowRefused({ reason: "invalid_proposal", detail: reviewed });
    if (reviewed.approvedValue !== undefined)
      yield* writeField(
        actorId,
        work,
        reviewed.step,
        field,
        input.fieldKey,
        reviewed.approvedValue,
      );
    else putStep(work, reviewed.step);
    yield* save(work);
    yield* record("workflows.reviewProposals", actorId, targetOf(work, step), {
      fieldKey: input.fieldKey,
      approveIds: input.approveIds,
      discardIds: input.discardIds,
    });
  }, transaction);

  const setProposalFilters = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setProposalFilters">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireWorkingStep(work, step);
    const field = yield* resolveField(work, step, input.fieldKey);
    const refusal = proposalFiltersRefusal(step, field, input.fieldKey, input.filters);
    if (refusal !== null)
      return yield* new WorkflowRefused({ reason: "invalid_proposal_filters", detail: refusal });
    const saved = input.filters.map((filter) => ({
      id: generateId(),
      fieldKey: input.fieldKey,
      question: filter.question,
      driftSummary: filter.driftSummary,
      items: filter.items,
    }));
    const retained = (step.proposalFilters ?? []).filter(
      (existing) => existing.fieldKey !== input.fieldKey,
    );
    const nextFilters = [...retained, ...saved];
    const { proposalFilters: _, ...rest } = step;
    putStep(work, {
      ...rest,
      ...(nextFilters.length > 0 ? { proposalFilters: nextFilters } : {}),
    });
    yield* save(work);
    yield* record("workflows.setProposalFilters", actorId, targetOf(work, step), {
      fieldKey: input.fieldKey,
      filterIds: saved.map(({ id }) => id),
    });
  }, transaction);

  const setCalculatedStepRow = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setCalculatedStepRow">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(step);
    const definition = definitionOf(work, step);
    if (definition.calculator?.kind !== "script" || !definition.calculator.review)
      return yield* new NotFound();
    const result = yield* scripts.read(work.ticket, definition);
    const review = result?.snapshot.review;
    if (review === undefined) return yield* refuse("calculation_pending");
    if (result?.snapshot.inputRevision !== input.revision)
      return yield* refuse("calculation_changed");
    if (!acceptsCalculationEdits(review.sections, input.rowId, input.values))
      return yield* refuse("invalid_calculator_edit");
    const rows = { ...step.calculation?.rows };
    const edited = Object.entries({ ...rows[input.rowId], ...input.values })
      .filter(([, value]) => value !== null)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => [key, typeof value === "string" ? value.trim() : value] as const);
    if (edited.length === 0) delete rows[input.rowId];
    else rows[input.rowId] = Object.fromEntries(edited);
    putStep(work, { ...step, calculation: { ...step.calculation, rows } });
    yield* save(work);
    yield* record("workflows.setCalculatedStepRow", actorId, targetOf(work, step), {
      rowId: input.rowId,
    });
  }, transaction);

  /** The step's calculation, to fill in or correct a record of its items input. */
  const loadItemCommand = Effect.fnUntraced(function* (
    actorId: string,
    stepId: string,
    recordKey: string,
  ) {
    const { work, step } = yield* loadForCommand(actorId, stepId);
    yield* requireActionable(step);
    const items = yield* scripts.readItems(work.ticket, definitionOf(work, step), step);
    if (items === null || !items.keys.includes(recordKey)) return yield* new NotFound();
    return { work, step, items, calculation: { rows: {}, ...step.calculation } };
  });

  const setCalculatedItem = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setCalculatedItem">,
  ) {
    const { work, step, items, calculation } = yield* loadItemCommand(
      actorId,
      input.stepId,
      input.recordKey,
    );
    const definition = items.view.definitions.find(({ id }) => id === input.fieldId);
    const values = input.values ?? {};
    if (
      definition === undefined ||
      items.view.readOnly?.includes(input.fieldId) ||
      !Object.keys(values).every(
        (key) => key === input.fieldId || key.startsWith(`${input.fieldId}.`),
      ) ||
      valuesProblem([definition], values) !== null
    )
      return yield* refuse("invalid_calculated_item");
    const kept = Object.entries(calculation.items?.[input.recordKey] ?? {}).filter(
      ([key]) => key !== input.fieldId && !key.startsWith(`${input.fieldId}.`),
    );
    const edited = Object.fromEntries([
      ...kept,
      // An entered field with nothing in it still stands in for the record's value.
      ...(input.values === null ? [] : Object.entries({ [input.fieldId]: null, ...values })),
    ]);
    const { [input.recordKey]: _previous, ...others } = calculation.items ?? {};
    putStep(work, {
      ...step,
      calculation: {
        ...calculation,
        items: Object.keys(edited).length === 0 ? others : { ...others, [input.recordKey]: edited },
      },
    });
    yield* save(work);
    yield* record("workflows.setCalculatedItem", actorId, targetOf(work, step), {
      recordKey: input.recordKey,
      fieldId: input.fieldId,
    });
  }, transaction);

  const excludeCalculatedItem = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"excludeCalculatedItem">,
  ) {
    const { work, step, calculation } = yield* loadItemCommand(
      actorId,
      input.stepId,
      input.recordKey,
    );
    const { [input.recordKey]: _previous, ...others } = calculation.excludedItems ?? {};
    putStep(work, {
      ...step,
      calculation: {
        ...calculation,
        excludedItems:
          input.reason === null
            ? others
            : {
                ...others,
                [input.recordKey]: {
                  reason: input.reason,
                  userId: actorId,
                  at: yield* DateTime.now,
                },
              },
      },
    });
    yield* save(work);
    yield* record("workflows.excludeCalculatedItem", actorId, targetOf(work, step), {
      recordKey: input.recordKey,
      isExcluded: input.reason !== null,
    });
  }, transaction);

  /** The step of a calculation that compares `recordKey` with `sourceRecordKey`, ready for edits. */
  const loadCandidateForCommand = Effect.fnUntraced(function* (
    actorId: string,
    input: {
      readonly stepId: string;
      readonly recordKey: string;
      readonly sourceRecordKey: string;
    },
  ) {
    const loaded = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(loaded.step);
    const items = yield* scripts.readItems(
      loaded.work.ticket,
      definitionOf(loaded.work, loaded.step),
      loaded.step,
    );
    const isCandidate = items?.view.candidateInputs.some(({ candidates }) =>
      candidates.some(
        ({ recordKey, sourceRecordKeys }) =>
          recordKey === input.recordKey && sourceRecordKeys.includes(input.sourceRecordKey),
      ),
    );
    if (isCandidate !== true) return yield* new NotFound();
    return loaded;
  });

  const setCandidateRemoved = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setCandidateRemoved">,
  ) {
    const { work, step } = yield* loadCandidateForCommand(actorId, input);
    const calculation = { rows: {}, ...step.calculation };
    const { [input.recordKey]: previous = [], ...others } = calculation.removedCandidates ?? {};
    const removedFrom = previous.filter((key) => key !== input.sourceRecordKey);
    if (input.isRemoved) removedFrom.push(input.sourceRecordKey);
    putStep(work, {
      ...step,
      calculation: {
        ...calculation,
        removedCandidates:
          removedFrom.length === 0 ? others : { ...others, [input.recordKey]: removedFrom },
      },
    });
    yield* save(work);
    yield* record("workflows.setCandidateRemoved", actorId, targetOf(work, step), {
      recordKey: input.recordKey,
      sourceRecordKey: input.sourceRecordKey,
      isRemoved: input.isRemoved,
    });
  }, transaction);

  const setCandidateNote = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setCandidateNote">,
  ) {
    const { work, step } = yield* loadCandidateForCommand(actorId, input);
    const calculation = { rows: {}, ...step.calculation };
    const { [input.recordKey]: previous = {}, ...others } = calculation.candidateNotes ?? {};
    const { [input.sourceRecordKey]: _, ...kept } = previous;
    const notes = input.note === null ? kept : { ...kept, [input.sourceRecordKey]: input.note };
    putStep(work, {
      ...step,
      calculation: {
        ...calculation,
        candidateNotes:
          Object.keys(notes).length === 0 ? others : { ...others, [input.recordKey]: notes },
      },
    });
    yield* save(work);
    yield* record("workflows.setCandidateNote", actorId, targetOf(work, step), {
      recordKey: input.recordKey,
      sourceRecordKey: input.sourceRecordKey,
      hasNote: input.note !== null,
    });
  }, transaction);

  const approveCalculatedStep = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"approveCalculatedStep">,
  ) {
    yield* requirePerson(
      actorId,
      "A person approves the calculated result: say in a step comment that it is ready for them.",
    );
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(step);
    const definition = definitionOf(work, step);
    if (definition.calculator?.kind !== "script" || !definition.calculator.review)
      return yield* new NotFound();
    const result = yield* scripts.read(work.ticket, definition);
    if (result?.snapshot.inputRevision !== input.revision)
      return yield* refuse("calculation_changed");
    if (!result.snapshot.review?.canApprove) return yield* refuse("calculation_not_ready");
    const items = yield* scripts.readItems(work.ticket, definition, step);
    if (items !== null && !items.isComplete) return yield* refuse("calculated_items_incomplete");
    if (step.calculation?.approvedRevision !== input.revision) {
      putStep(work, {
        ...step,
        calculation: {
          ...step.calculation,
          rows: step.calculation?.rows ?? {},
          approvedRevision: input.revision,
        },
      });
      yield* save(work);
      yield* record("workflows.approveCalculatedStep", actorId, targetOf(work, step), {
        revision: input.revision,
      });
    }
  }, transaction);

  /**
   * A member, or an automation's run on its step, confirms an entry. A step done once approved
   * completes itself with the confirmation that leaves none pending.
   */
  const confirmRecordEntry = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"confirmRecordEntry">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(step);
    const definition = definitionOf(work, step);
    const reviewed = withConfirmedRecordEntry(definition.fields, step, input);
    if (typeof reviewed === "string")
      return yield* new WorkflowRefused({ reason: "invalid_record_review", detail: reviewed });
    putStep(work, reviewed);
    yield* record("workflows.confirmRecordEntry", actorId, targetOf(work, step), {
      fieldKey: `${input.groupFieldId}.${input.rowId}`,
    });
    const isDone =
      definition.isDoneWhenApproved === true &&
      recordReviewsOf(definition.fields, reviewed).every(({ entries }) =>
        entries.every(({ isConfirmed }) => isConfirmed),
      );
    // One that can't complete yet, such as when the next step can't start, stays open.
    const completed = isDone
      ? yield* completeStep(work, reviewed, actorId).pipe(
          Effect.catchTags({ WorkflowRefused: () => Effect.succeed(null) }),
        )
      : null;
    // Completing saved it, after stopping the step's runs.
    if (completed === null) yield* save(work);
  }, transaction);

  /**
   * Completes the step and enters the next one, stopping the step's runs except for the run
   * asking, whose phase goes on to its end.
   */
  const completeStep = Effect.fnUntraced(function* (work: Work, step: Step, actorId: string) {
    const definition = definitionOf(work, step);
    const binding = definition.calculator;
    if (binding?.kind === "script") {
      const result = yield* scripts.read(work.ticket, definition);
      if (result === null) return yield* refuse("calculation_pending");
      if (binding.review) {
        if ((yield* agents.get(actorId)) !== null)
          return yield* new AccessDenied({ message: "A step member sends the calculated result." });
        if (!result.snapshot.review?.canApprove) return yield* refuse("calculation_not_ready");
        if (step.calculation?.approvedRevision !== result.snapshot.inputRevision)
          return yield* refuse("calculation_changed");
      }
      step = {
        ...step,
        values: applyScriptResultValues(step.values, readScriptResultValues(result.snapshot)),
      };
    }
    const refusal = stepCompletionRefusal(work.version.steps, definition, work.ticket, step);
    if (refusal !== null) return yield* new WorkflowRefused({ reason: refusal });
    const completed = completeTicketStep(
      work.ticket,
      work.version.steps,
      step,
      yield* DateTime.now,
    );
    // The next step is entered whole or not at all: nothing is completed when it can't start.
    const entryRefusal =
      completed.next === null
        ? null
        : stepEntryRefusal(work.version.steps, completed.ticket, completed.next);
    if (entryRefusal !== null) return yield* refuse(entryRefusal);
    const chatId = Option.getOrUndefined(yield* Effect.serviceOption(CurrentActor))?.chatId ?? null;
    yield* stopStepRuns(work, step, undefined, chatId);
    const snapshot = yield* stepContents(work, step);
    const linkedFileIds = (fields: ReadonlyArray<FieldView>): ReadonlyArray<AttachmentId> =>
      fields.flatMap((field) => [
        ...field.records.flatMap((record) => record.files.map(({ id }) => id)),
        ...field.rows.flatMap((row) => linkedFileIds(row.fields)),
      ]);
    const fields = [...snapshot.fields, ...snapshot.inputs];
    const attachments = new Set([
      ...snapshot.files.map(({ id }) => id),
      ...buildFieldFileIds(fields).filter(isAttachmentId),
      ...linkedFileIds(fields),
    ]);
    yield* tickets.completedSteps.save(work.ticket.id, step.id, snapshot, [...attachments]);
    work.ticket = completed.ticket;
    let nextStepId: string | null = null;
    if (completed.next !== null) {
      const entered = yield* enterStep(work, completed.next, null, step.assignee, actorId);
      if (completed.next.calculator?.kind === "script") {
        const values = yield* scripts.readValues(work.ticket, completed.next);
        if (values !== null)
          putStep(work, { ...entered, values: applyScriptResultValues(entered.values, values) });
      }
      yield* startEnteredAutomations(work, entered);
      if (
        completed.next.calculator !== undefined &&
        (yield* agents.get(actorId)) === null &&
        (yield* isStepMember(work, entered, actorId))
      )
        nextStepId = entered.id;
    }
    yield* save(work);
    yield* record("workflows.markStepDone", actorId, targetOf(work, step));
    return { nextStepId };
  });
  const markStepDone = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    if (
      (yield* agents.get(actorId)) !== null &&
      ((yield* chatOrigin)?.kind !== "automation" ||
        !(yield* capabilities.listForAgent(actorId)).some(
          ({ id }) => id === STEP_COMPLETION_CAPABILITY_ID,
        ))
    )
      return yield* new AccessDenied({
        message: "Step completion requires a member or an authorized step automation.",
      });
    const { work, step } = yield* loadForCommand(actorId, stepId);
    yield* requireActionable(step);
    return yield* completeStep(work, step, actorId);
  }, transaction);

  const setStepAssignee = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setStepAssignee">,
  ) {
    const { work, step } = yield* loadStep(input.stepId);
    // Those who manage the project reassign any step of an open ticket, completed ones too, so
    // that a member can leave; they need not see the step. Its members reassign it while it's live.
    if (!canManageProject(yield* actorOf(actorId), work.project)) {
      yield* requireSees(work, step, actorId);
      if (!isLive(step)) return yield* refuse("step_not_actionable");
    }
    yield* requireOpen(work);
    if (input.assignee !== null && !(yield* isStepMember(work, step, input.assignee)))
      return yield* refuse("not_step_member");
    if (input.assignee === step.assignee) return;
    const reassigned: Step = { ...step, assignee: input.assignee };
    putStep(work, reassigned);
    if (isLive(step))
      yield* notify({
        kind: "to_do",
        to: input.assignee,
        project: work.project,
        step: reassigned,
        actorId,
      });
    yield* save(work);
    yield* record("workflows.setStepAssignee", actorId, targetOf(work, step), {
      assignee: input.assignee,
    });
  }, transaction);

  const blockStep = Effect.fnUntraced(function* (actorId: string, input: Payload<"blockStep">) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(step);
    const reason = yield* requireReason(input.reason);
    yield* stopStepRuns(work, step);
    putStep(work, { ...step, status: { type: "blocked", at: yield* DateTime.now, reason } });
    yield* save(work);
    yield* record("workflows.blockStep", actorId, targetOf(work, step));
  }, transaction);

  const unblockStep = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    const { work, step } = yield* loadForCommand(actorId, stepId);
    if (step.status.type !== "blocked") {
      return yield* new WorkflowRefused({ reason: "step_not_actionable" });
    }
    putStep(work, { ...step, status: { type: "working", at: yield* DateTime.now } });
    yield* save(work);
    yield* record("workflows.unblockStep", actorId, targetOf(work, step));
  }, transaction);

  const commentOnStep = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"commentOnStep">,
  ) {
    // Anyone who reads a step comments on it, also once it is done.
    const { work, step } = yield* loadStepFor(input.stepId);
    const access = yield* accessOf(work, actorId);
    if (
      access === null ||
      (!canSeeStep(access, work.ticket, step) && !canBrowseHistory(work, access, step))
    )
      return yield* new NotFound();
    const author = yield* users.get(actorId);
    // People read an agent's comment in their language, as its reports.
    if (author === null && input.translations === undefined)
      return yield* refuse("comment_untranslated");
    const commentId = generateId();
    yield* tickets.insertComment(work.ticket.id, {
      id: commentId,
      author: actorId,
      body: input.body,
      ...(input.translations === undefined ? {} : { translations: input.translations }),
      createdAt: yield* DateTime.now,
      stepId: step.id,
    });
    yield* record("workflows.commentOnStep", actorId, targetOf(work, step), { commentId });
    // Only a person's comment starts a run, so that no run answers another.
    if (author === null) return;
    for (const automationId of definitionOf(work, step).automationIds) {
      if (automationTriggerOf(work.project, step.stepDefinitionId, automationId) !== "mention")
        continue;
      // A statechart has nothing to answer a comment with.
      const automation = yield* automations.get(AutomationId.make(automationId));
      if (automation === null || !mentions(input.body, automation.title)) continue;
      if (!(yield* canRunOnSteps(automation.agentId, actorId, work, step)))
        return yield* refuse("invalid_automations");
      yield* startAgentRun(
        work,
        step,
        automation,
        { startedByActorId: actorId, isAutomatic: false },
        {
          author: author.displayName,
          isAssignee: step.assignee === actorId,
          isClosed: work.ticket.status.type !== "open" || !isActionable(step),
          body: input.body,
        },
      );
      yield* record("workflows.runStepAutomation", actorId, targetOf(work, step), {
        automationId,
      });
    }
  }, transaction);
  const attachStepFile = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"attachStepFile">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    const { fieldKey } = input;
    yield* requireWorkingStep(work, step);
    const field = yield* resolveField(work, step, fieldKey);
    if (field.type !== "file") {
      return yield* new WorkflowRefused({
        reason: "invalid_field_value",
        detail: `${fieldKey} is a ${field.type} field, not a file field: set it with its value instead.`,
      });
    }
    for (const previous of yield* files.forStep(step.id)) {
      if (previous.fieldKey === fieldKey) yield* files.detach(previous.id);
    }
    const claimed = yield* files.claimForStep({
      id: input.attachmentId,
      actor: actorId,
      stepId: step.id,
      fieldKey,
    });
    if (claimed === null) return yield* new NotFound();
    if (claimed.sizeBytes === 0) {
      return yield* new WorkflowRefused({ reason: "invalid_attachment" });
    }
    yield* record("workflows.attachStepFile", actorId, targetOf(work, step), {
      attachmentId: claimed.id,
      fieldKey,
    });
    putStep(work, { ...step, values: { ...step.values, [fieldKey]: claimed.id } });
    yield* save(work);
  }, transaction);

  const loadStepExport = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"exportStepResult">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(step);
    const definition = definitionOf(work, step);
    const calculator = definition.calculator;
    if (calculator?.exportTemplateId === undefined) return yield* new NotFound();
    const items = yield* scripts.readItems(work.ticket, definition, step);
    if (items !== null && !items.isComplete) return yield* refuse("calculated_items_incomplete");
    const result = yield* scripts.readExport(work.ticket, definition, step);
    return result ?? (yield* refuse("calculation_pending"));
  });

  const exportStepResult = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"exportStepResult">,
  ) {
    const exportPlan = yield* transaction(loadStepExport(actorId, input));
    const bytes = yield* scripts.exportFile(exportPlan).pipe(
      Effect.mapError(
        (error) =>
          new WorkflowRefused({
            reason: "file_export_failed",
            ...(error._tag === "ExecutionFailed" ? { detail: error.reason } : {}),
          }),
      ),
    );
    const file = yield* files
      .upload(
        {
          type: "file",
          name: exportPlan.config.filename,
          mimeType: exportPlan.config.mimeType,
          sizeBytes: bytes.byteLength,
        },
        actorId,
        Stream.succeed(bytes),
      )
      .pipe(Effect.mapError(() => refuse("invalid_attachment")));
    return yield* transaction(
      Effect.gen(function* () {
        const current = yield* loadStepExport(actorId, input);
        if (current.revision !== exportPlan.revision) return yield* refuse("calculation_changed");
        // Held by the step for its download, in none of its fields.
        const claimed = yield* files.claimForStep({
          id: file.id,
          actor: actorId,
          stepId: input.stepId,
          fieldKey: null,
        });
        if (claimed === null) return yield* new NotFound();
        return { id: file.id, name: file.name };
      }),
    );
  });

  const listAssignments = Effect.fnUntraced(function* (actorId: string) {
    const openTickets = yield* tickets.listOpenInvolving(actorId);
    const works = yield* Effect.forEach(openTickets, workOf, { concurrency: "unbounded" });
    const assignments: Array<AssignmentView> = [];
    for (const work of works) {
      for (const step of work.ticket.steps) {
        if (!isLive(step) || step.assignee !== actorId) continue;
        assignments.push({
          ticket: summaryOf(work.ticket),
          step,
          projectName: work.project.name,
          stepName: nameOf(work, step),
          parentNames: ancestorSteps(work.ticket, step)
            .toReversed()
            .map((parent) => nameOf(work, parent)),
        });
      }
    }
    return assignments.toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.step.status.at) - DateTime.toEpochMillis(right.step.status.at),
    );
  });

  const describe = Effect.fnUntraced(function* (rows: ReadonlyArray<Notification>) {
    if (rows.length === 0) return [] as Array<NotificationView>;
    const projectIds = [...new Set(rows.map((notification) => notification.projectId))];
    const stepIds = [
      ...new Set(
        rows.flatMap((notification) => (notification.stepId === null ? [] : [notification.stepId])),
      ),
    ];
    const [loadedProjects, loadedTickets] = yield* Effect.all(
      [
        Effect.forEach(
          projectIds,
          (projectId) =>
            projects.get(projectId).pipe(Effect.map((project) => [projectId, project] as const)),
          { concurrency: "unbounded" },
        ),
        tickets.listStepSummaries(stepIds),
      ],
      { concurrency: "unbounded" },
    );
    const projectById = new Map(loadedProjects);
    const summaryByStepId = new Map(loadedTickets.map((summary) => [summary.stepId, summary]));
    const versionIds = [...new Set(loadedTickets.map((summary) => summary.workflowVersionId))];
    const versionById = new Map(
      yield* Effect.forEach(
        versionIds,
        (versionId) =>
          workflows.versions
            .get(versionId)
            .pipe(Effect.map((version) => [versionId, version] as const)),
        { concurrency: "unbounded" },
      ),
    );
    const views: Array<NotificationView> = [];
    for (const notification of rows) {
      const project = projectById.get(notification.projectId) ?? null;
      if (project === null) continue;
      const summary =
        notification.stepId === null ? null : (summaryByStepId.get(notification.stepId) ?? null);
      const version =
        summary === null ? null : (versionById.get(summary.workflowVersionId) ?? null);
      views.push({
        ...notification,
        projectName: project.name,
        ticketTitle: summary?.ticketTitle ?? null,
        stepName:
          summary === null || summary.stepDefinitionId === null || version === null
            ? null
            : (findStep(version.steps, summary.stepDefinitionId)?.step.name ?? null),
      });
    }
    return views;
  });

  const listNotifications = Effect.fnUntraced(function* (actorId: string) {
    const [unread, list] = yield* Effect.all(
      [notifications.unreadCount(actorId), notifications.list(actorId, NOTIFICATIONS_LIMIT)],
      { concurrency: "unbounded" },
    );
    return {
      unread,
      notifications: yield* describe(list),
    };
  });

  const markNotificationRead = Effect.fnUntraced(function* (
    actorId: string,
    notificationId: string,
  ) {
    if ((yield* notifications.get(notificationId, actorId)) === null) return yield* new NotFound();
    yield* notifications.markRead({ id: notificationId, userId: actorId, at: yield* DateTime.now });
  });

  const memberDeactivated = Effect.fnUntraced(function* (userId: string) {
    const all = yield* projects.list;
    for (const project of all) {
      if (!project.adminUserIds.includes(userId)) continue;
      if (lastAdminRefusal(yield* activeAdminIds(project)) !== null)
        return yield* new UserRefused({ reason: "last_project_admin" });
    }
    for (const project of all) {
      if (!project.isArchived && Object.values(project.defaultAssignees).includes(userId))
        yield* tellAdmins(project);
    }
  });

  const loadAutomation = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"runStepAutomation">,
  ) {
    const loaded = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(loaded.step);
    if (!definitionOf(loaded.work, loaded.step).automationIds.includes(input.automationId))
      return yield* new NotFound();
    return loaded;
  });
  const runStepAutomation = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"runStepAutomation">,
  ) {
    const { work, step } = yield* loadAutomation(actorId, input);
    const automation = yield* requireStepAutomation(input.automationId, actorId, work, step);
    yield* stopStepRuns(work, step, (id) => id === automation.id);
    yield* startStepRun(work, step, automation, { startedByActorId: actorId, isAutomatic: false });
    yield* record("workflows.runStepAutomation", actorId, targetOf(work, step), {
      automationId: automation.id,
    });
  }, transaction);
  const stopStepAutomation = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"stopStepAutomation">,
  ) {
    const { work, step } = yield* loadAutomation(actorId, input);
    for (const automationId of yield* stopStepRuns(work, step, (id) => id === input.automationId))
      yield* automationEnded(
        { ticketId: work.ticket.id, stepId: step.id, automationId },
        actorId,
        null,
      );
    yield* record("workflows.stopStepAutomation", actorId, targetOf(work, step), {
      automationId: input.automationId,
    });
  }, transaction);
  /** A step's inputs name other steps and their fields, which its members don't get to know. */
  const withoutInputs = (step: StepDefinition): StepDefinition =>
    new StepDefinition({ ...step, inputs: [], subSteps: step.subSteps.map(withoutInputs) });
  const getProjectWorkflow = Effect.fnUntraced(function* (actorId: string, projectId: string) {
    yield* requireChatProject(projectId);
    const { project, steps } = yield* projectAccess.load(actorId, projectId);
    const adopted = yield* found(adoptedOf(project));
    return {
      projectId: project.id,
      name: project.name,
      steps: adopted.steps.filter((step) => steps.has(step.id)).map(withoutInputs),
    };
  });
  /** A ticket as `access` shows it: without the steps it hides. */
  const visibleTicket = (ticket: Ticket, access: NonNullable<TicketAccess>): Ticket => ({
    ...ticket,
    steps: ticket.steps.filter((step) => canSeeStep(access, ticket, step)),
  });
  const listTickets = Effect.fnUntraced(function* (actorId: string, input: Payload<"listTickets">) {
    yield* requireChatProject(input.projectId);
    const { project, steps } = yield* projectAccess.load(actorId, input.projectId);
    const versions = yield* versionsOf(project.workflowId);
    const visible = (yield* tickets.listForProject(project.id, input.query ?? "")).flatMap(
      (ticket) => {
        const version = versions.find(({ id }) => id === ticket.workflowVersionId);
        const access = version === undefined ? null : ticketAccess(steps, version, ticket);
        return access === null ? [] : [visibleTicket(ticket, access)];
      },
    );
    return { total: visible.length, tickets: visible.slice(0, 100) };
  });
  const getTicket = Effect.fnUntraced(function* (actorId: string, input: Payload<"getTicket">) {
    const work = yield* loadTicket(input.ticketId);
    yield* requireChatProject(work.project.id);
    const access = yield* accessOf(work, actorId);
    if (access === null) return yield* new NotFound();
    return visibleTicket(work.ticket, access);
  });
  /**
   * Whether `userId` reads a step's file: they see its step, or see a step that declares the field
   * it fills as an input.
   */
  const canReadStepFile = Effect.fnUntraced(function* (userId: string, file: Attachment) {
    const loaded = file.stepId === null ? null : yield* Effect.option(loadStep(file.stepId));
    if (loaded === null || Option.isNone(loaded)) return false;
    const { work, step } = loaded.value;
    const access = yield* accessOf(work, userId);
    if (canSeeStep(access, work.ticket, step)) return true;
    if (canBrowseHistory(work, access, step) && !(yield* tickets.completedSteps.has(step.id)))
      return true;
    const isInput = isSameInput({
      stepId: step.stepDefinitionId,
      fieldId: file.fieldKey?.split(".")[0] ?? "",
    });
    return work.ticket.steps.some(
      (reader) =>
        canSeeStep(access, work.ticket, reader) && definitionOf(work, reader).inputs.some(isInput),
    );
  });
  const completedStepFileAccess = Effect.fnUntraced(function* (userId: string, id: AttachmentId) {
    const holders = yield* tickets.completedSteps.holdingFile(id);
    if (holders.length === 0) return null;
    for (const holder of holders) {
      const work = yield* loadTicket(holder.ticketId).pipe(Effect.option);
      if (Option.isNone(work)) continue;
      const step = stepIn(work.value, holder.stepId);
      if (step === null) continue;
      const access = yield* accessOf(work.value, userId);
      if (canSeeStep(access, work.value.ticket, step) || canBrowseHistory(work.value, access, step))
        return true;
    }
    return false;
  });
  yield* chats.onEnd(
    Effect.fnUntraced(function* (chatId, skipReason) {
      const origin = yield* chatRepository.origins.get(chatId);
      if (origin?.kind === "automation" && origin.trigger.type === "step")
        yield* automationEnded(origin.trigger, null, skipReason);
    }),
  );
  yield* chartRuns.onNews(({ step, automationId }, news) => {
    if (step === null) return Effect.void;
    const run = { ...step, automationId };
    return news === "ended" ? automationEnded(run, null, null) : automationWaits(run);
  });
  // The next phase works on the step as the one before left it, and gets that one's final answer.
  yield* chats.onNextPhase(
    Effect.fnUntraced(function* (origin, automation, phase) {
      const { work, step } = yield* loadAutomationStep(origin).pipe(
        // The step can't be worked on anymore.
        Effect.mapError(() => new Refused({ reason: "agent_unavailable" })),
      );
      const { trigger } = origin;
      const ended = trigger.type === "step" ? (trigger.phase ?? 1) : 1;
      const answer = yield* chats.finalAnswer(origin.chatId);
      return {
        trigger: { ...trigger, isAutomatic: true, phase: ended + 1 },
        title: runTitleOf(work, step),
        input: yield* buildAutomationInput(
          work,
          step,
          phase,
          answer === null ? undefined : { title: automation.title, phase: ended, answer },
        ),
      };
    }),
  );

  return {
    getProjectWorkflow,
    listTickets,
    getTicket,
    canReadStepFile,
    completedStepFileAccess,
    memberDeactivated,
    runStepAutomation,
    stopStepAutomation,
    listWorkflows: Effect.flatMap(workflows.list, (list) =>
      Effect.forEach(list, (workflow) =>
        Effect.map(latestOf(workflow.id), (version) => ({ workflow, version })),
      ),
    ),
    getWorkflow: (actorId: string, workflowId: string) =>
      Effect.gen(function* () {
        const workflow = yield* found(workflows.get(workflowId));
        const actor = yield* actorOf(actorId);
        const version = yield* latestOf(workflowId);
        const canEdit = canEditWorkflow(actor, workflow);
        return {
          workflow,
          version,
          canEdit,
          canSetEditors: canSetWorkflowEditors(actor, workflow),
          calculators: canEdit ? yield* scripts.options(workflow, actorId) : [],
        };
      }),
    listProjects,
    listBoards: projectAccess.list,
    listStartableProjects,
    getProject,
    getProjectBoard,
    createWorkflow,
    renameWorkflow,
    setWorkflowEditors,
    archiveWorkflow,
    saveWorkflowDraft,
    createProject,
    adoptWorkflowVersion,
    updateProject,
    addStepMember,
    removeStepMember,
    listStepAssignments,
    archiveProject,
    startTicket,
    fileSupportRequest,
    cancelTicket,
    readStep,
    readStepFields,
    getStepScripts,
    editStepScript,
    getStepRecord: Effect.fnUntraced(function* (
      actorId: string,
      { stepId, collectionId, key }: Payload<"getStepRecord">,
    ) {
      const ticket = yield* found(tickets.getByStepId(stepId));
      const view = yield* getStep(actorId, ticket.id, stepId, undefined, ticket);
      const record = listStepRecords(view).find(
        (record) => record.collectionId === collectionId && record.key === key,
      );
      if (record === undefined) return yield* new NotFound();
      return record;
    }),
    watchStep: (actorId: string, stepId: string, shouldSummarizeRecords: boolean) =>
      Stream.unwrap(
        Effect.map(
          Effect.all([found(tickets.getByStepId(stepId)), activeActor(actorId)], {
            concurrency: "unbounded",
          }).pipe(Effect.withSpan("rpc.workflows.watchStep.lookup")),
          ([ticket, actor]) => {
            const interests: RecordInterests = new Map();
            const sent = <V extends StepRecords & { readonly ticket: Ticket }>(view: V) => {
              const shown = shouldSummarizeRecords ? summarizeStepRecords(view) : view;
              return PerfTrace.annotatePayloadSize(sentStepView(shown)).pipe(Effect.as(shown));
            };
            const read = getStep(actorId, ticket.id, stepId, interests).pipe(
              Effect.flatMap(sent),
              Effect.withSpan("rpc.workflows.watchStep.refresh"),
            );
            const initialRead = getStep(actorId, ticket.id, stepId, interests, ticket, actor).pipe(
              Effect.flatMap(sent),
              Effect.withSpan("rpc.workflows.watchStep.initial"),
            );
            return tickets.watch(ticket, read, observeRecords(interests), initialRead);
          },
        ),
      ).pipe(Stream.changesWith(sameStepView)),
    getStepResultHistory: Effect.fnUntraced(function* (
      actorId: string,
      input: Payload<"getStepResultHistory">,
    ) {
      const work = yield* loadTicket(input.ticketId);
      const step = work.ticket.steps.find(
        ({ stepDefinitionId }) => stepDefinitionId === input.stepDefinitionId,
      );
      const members = yield* memberOf(actorId, work.project.id);
      const access = ticketAccess(members, work.version, work.ticket);
      if (
        step === undefined ||
        !members.has(input.stepDefinitionId) ||
        (!canSeeStep(access, work.ticket, step) && !canBrowseHistory(work, access, step))
      )
        return yield* new NotFound();
      return yield* tickets.resultHistory.list(
        input.ticketId,
        input.stepDefinitionId,
        input.resultKey,
      );
    }, transaction),
    setCalculatedStepRow,
    setCalculatedItem,
    excludeCalculatedItem,
    setCandidateRemoved,
    setCandidateNote,
    approveCalculatedStep,
    setRecordAssociation,
    removeAssociatedRecord,
    setStepField,
    proposeStepField,
    approveProposal,
    confirmRecordEntry,
    discardProposal,
    reviewProposals,
    setProposalFilters,
    markStepDone,
    setStepAssignee,
    blockStep,
    unblockStep,
    commentOnStep,
    attachStepFile,
    exportStepResult,
    listAssignments,
    listNotifications,
    markNotificationRead,
  };
});

export class WorkflowService extends Context.Service<
  WorkflowService,
  Effect.Success<typeof make>
>()("t45/workflows/WorkflowService") {}

export const layer = Layer.effect(WorkflowService, make);
