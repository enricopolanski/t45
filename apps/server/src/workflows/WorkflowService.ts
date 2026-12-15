import {
  AutomationId,
  formatHandoff,
  type Handoff,
  resultInstruction,
} from "@t45/contracts/models/Automation";
import {
  AutomationRunInput,
  type MentionRequest,
  type PhaseRequest,
} from "@t45/contracts/models/AutomationProgram";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { AutomationRuns, type StepRuns } from "../automations/AutomationRuns.ts";
import { AccessDenied, CurrentActor } from "@t45/contracts/auth/Authorization";
import type { Principal, Scope } from "@t45/contracts/models/Grant";
import type {
  Execution,
  ProgramEvent,
  Refused as ProgramRefused,
} from "@t45/contracts/models/Program";
import {
  BlockEvent,
  CancelEvent,
  CLOSED,
  isRunSlot,
  EnterStep,
  FIELDS,
  FollowUps,
  keysOfReadFields,
  LeaveStep,
  REVIEWS,
  RunEvent,
  runSlotOf,
  START_RUN,
  StartRunEvent,
  StepEvent,
  StopRunEvent,
  TicketInput,
  UpdateEvent,
  WORKFLOW_EFFECTS,
} from "@t45/contracts/models/WorkflowProgram";
import * as PromptService from "../chats/PromptService.ts";
import { Authority } from "../runtime/Authority.ts";
import { ProgramRepository } from "../runtime/ProgramRepository.ts";
import { EffectRefused, type RaisedEvent, Runtime, type TurnContext } from "../runtime/Runtime.ts";
import * as ProjectAssistant from "./ProjectAssistant.ts";
import { ticketInput, ticketPublication, ticketStarter } from "./TicketProgram.ts";
import { makeActiveActor } from "../auth/Authentication.ts";
import { makeCallerOf } from "../auth/Caller.ts";
import { Workflows } from "@t45/contracts/resources/Workflows";
import { ScriptOutputs } from "@t45/contracts/resources/Runner";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatEvents } from "../chats/ChatEvents.ts";
import {
  type InputPayload,
  inputRefusal,
  type Refusal as ChatRefusal,
} from "@t45/contracts/models/Chat";
import type { Trigger } from "@t45/contracts/models/ChatOrigin";
import { type Agent, canManage, canUse } from "@t45/contracts/models/Agent";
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
  AutomationSkipReason,
  automationTriggerOf,
  mentions,
  stepInTicket,
  childSteps,
  ancestorSteps,
  putTicketStep,
  carriedVisit,
  definitionProblem,
  endVisits,
  latestVisit,
  linearWorkflow,
  stepsOf,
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
  intersectTicketAccess,
  isInScope,
  isWholeProjectScope,
  scopedAccess,
  sharedSteps,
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
  StepDefinition,
  type Ticket,
  type Project,
  type Workflow,
  type TicketAccess,
  type WorkflowDefinition,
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
  missingRow,
  resolveFieldPath,
  recordKeys,
  rowIds,
  valuesProblem,
} from "@t45/contracts/models/Field";
import { completingEvent, DONE, stepEvents, viewKey } from "@t45/contracts/models/WorkflowChart";
import type { AssignmentView } from "@t45/contracts/resources/Assignments";
import {
  applyScriptResultValues,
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
import { StepView } from "@t45/contracts/resources/Workflows";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as NodeCrypto from "node:crypto";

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
import { makeScriptCalculations } from "./ScriptCalculations.ts";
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
/** Why a phase's first message can't be sent to its agent, as the step keeps it. */
const SKIP_REASON_OF_CHAT_REFUSAL: Partial<Record<ChatRefusal, AutomationSkipReason>> = {
  agent_unavailable: "automation_unavailable",
  input_too_long: "step_too_large",
  too_many_files: "step_too_large",
  attachments_too_large: "step_too_large",
  file_unavailable: "file_unavailable",
};
const isAutomationId = Schema.is(AutomationId);
const encodeRunInput = Schema.encodeSync(Schema.toCodecJson(AutomationRunInput));
const decodeTicketInput = Schema.decodeUnknownSync(TicketInput);
const decodeEnter = Schema.decodeUnknownSync(EnterStep);
const decodeLeave = Schema.decodeUnknownSync(LeaveStep);
const decodeFollowUps = Schema.decodeUnknownSync(FollowUps);
const decodeBlock = Schema.decodeUnknownSync(BlockEvent);
const decodeStepEvent = Schema.decodeUnknownSync(StepEvent);
const decodeCancel = Schema.decodeUnknownSync(CancelEvent);
const decodeRun = Schema.decodeUnknownSync(RunEvent);
const decodeStartRun = Schema.decodeUnknownSync(StartRunEvent);
const decodeStopRun = Schema.decodeUnknownSync(StopRunEvent);
const decodeUpdate = Schema.decodeUnknownSync(UpdateEvent);
/** A top step's script ended: its output, with the revision of the inputs it ran on. */
const decodeCalculated = Schema.decodeUnknownSync(
  Schema.Struct({ step: Schema.String, revision: Schema.String, output: ScriptOutputs }),
);
/** A run on a step ended by itself: done, with why its phase was skipped, or failed. */
const decodeRunEnded = Schema.decodeUnknownSync(
  Schema.Struct({
    step: Schema.String,
    automation: AutomationId,
    isMention: Schema.Boolean,
    event: Schema.Struct({
      output: Schema.optionalKey(Schema.Struct({ skipped: Schema.NullOr(Schema.String) })),
      error: Schema.optionalKey(Schema.Struct({ reason: Schema.String })),
    }),
  }),
);
const isSkipReason = Schema.is(AutomationSkipReason);
const isWorkflowRefused = Schema.is(WorkflowRefused);
const isNotFound = Schema.is(NotFound);
const isAccessDenied = Schema.is(AccessDenied);
/** The commands that change a ticket's data, each a turn of its execution; reviews are its own events. */
const UPDATE_COMMANDS = [
  "setStepField",
  "setRecordAssociation",
  "removeAssociatedRecord",
  "setProposalFilters",
  "setCalculatedStepRow",
  "setCalculatedItem",
  "excludeCalculatedItem",
  "setCandidateRemoved",
  "setCandidateNote",
  "attachStepFile",
  "setStepAssignee",
] as const;
type UpdateCommand = (typeof UPDATE_COMMANDS)[number];
type ReviewEventName = keyof typeof REVIEWS;
type TicketCommand = UpdateCommand | (typeof REVIEWS)[ReviewEventName];
const isUpdateCommand = (command: string): command is UpdateCommand =>
  (UPDATE_COMMANDS as ReadonlyArray<string>).includes(command);
const commandCodecs = new Map(
  [...UPDATE_COMMANDS, ...Object.values(REVIEWS)].map((command) => {
    const codec = Schema.toCodecJson(Workflows.requests.get(`workflows.${command}`)!.payloadSchema);
    return [
      command,
      { encode: Schema.encodeSync(codec), decode: Schema.decodeUnknownSync(codec) },
    ] as const;
  }),
);
/** The id of what a caller's command makes, the same each time they repeat the command. */
const idOfCommand = (caller: ReadonlyArray<Principal>, commandId: string) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([caller, commandId]))
    .digest("base64url")
    .slice(0, 21);
const requestText = (request: MentionRequest | null) =>
  request === null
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

  const automationRuns = yield* AutomationRuns;
  const runtime = yield* Runtime;
  const programs = yield* ProgramRepository;
  const authority = yield* Authority;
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
  const callerOf = yield* makeCallerOf;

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
    yield* commandLog.append({ command, actorId, ...target, details });
  });
  const targetOf = (work: Work, step?: Step) => ({
    projectId: work.project.id,
    ticketId: work.ticket.id,
    stepId: step?.id,
  });

  /** A ticket's steps are entered from its own version, which never changes once adopted. */
  const definitionOf = (work: Work, step: Step) =>
    findStep(stepsOf(work.version), step.stepDefinitionId)!.step;

  const nameOf = (work: Work, step: Step) => definitionOf(work, step).name;

  const stepIn = (work: Work, stepId: string) => stepInTicket(work.ticket, stepId);
  const putStep = (work: Work, step: Step) => {
    work.ticket = putTicketStep(work.ticket, step);
  };

  const save = (work: Work) => tickets.update(work.ticket);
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

  /**
   * What a call of `actorId` reaches in a project: the workflow's steps, by definition id, it sees
   * as their member, and the scope that bounds an agent run's calls, null for a person's. A
   * person's steps are their own. A run's are those every person and agent in its chain is a member
   * of, and none outside the project its scope names.
   */
  const reachIn = Effect.fnUntraced(function* (actorId: string, projectId: string) {
    const { actorIds, projectIds, run } = yield* callerOf(actorId);
    const scope = run?.scope ?? null;
    if (
      (scope !== null && scope.projectId !== projectId) ||
      projectIds.some((id) => id !== projectId)
    )
      return { steps: new Set<string>(), scope };
    const memberships = yield* Effect.forEach(actorIds, (id) => memberOf(id, projectId), {
      concurrency: "unbounded",
    });
    return { steps: sharedSteps(memberships), scope };
  });
  /**
   * The ticket steps among `stepIds` that a call of `actorId` reaches as each step's page decides:
   * as a member of the step its ticket is on, which shows that step and the done ones its history
   * access consults, or of every step once the ticket is closed; an agent's run only inside its
   * grant's scope with every person and agent of its chain reaching it. Being an organization admin
   * shows no ticket's work.
   */
  const listReachedSteps = Effect.fnUntraced(function* (
    actorId: string,
    stepIds: ReadonlyArray<string>,
  ) {
    const wanted = new Set(stepIds);
    const onSteps = yield* tickets.listLightByStepIds([...wanted]);
    const reachByProject = new Map(
      yield* Effect.forEach(
        new Set(onSteps.map(({ projectId }) => projectId)),
        (projectId) =>
          Effect.map(
            Effect.all([projects.get(projectId), reachIn(actorId, projectId)]),
            ([project, reach]) => [projectId, { project, ...reach }] as const,
          ),
        { concurrency: "unbounded" },
      ),
    );
    const versions = new Map(
      yield* Effect.forEach(
        new Set(onSteps.map(({ workflowVersionId }) => workflowVersionId)),
        (id) => Effect.map(workflows.versions.get(id), (version) => [id, version] as const),
        { concurrency: "unbounded" },
      ),
    );
    return onSteps.flatMap((ticket) => {
      const { project, steps, scope } = reachByProject.get(ticket.projectId)!;
      const version = versions.get(ticket.workflowVersionId) ?? null;
      if (project === null || version === null) return [];
      const access = ticketAccess(steps, version, ticket);
      return ticket.steps.flatMap((step) =>
        wanted.has(step.id) &&
        isInScope(scope, project, version, ticket, step) &&
        (canSeeStep(access, ticket, step) ||
          canReadStepHistory(access, project, version, ticket, step))
          ? [{ ticket, version, step }]
          : [],
      );
    });
  });
  /** What a call of `actorId` sees of a ticket, as `reachIn` decides it. */
  const accessOf = (work: Work, actorId: string) =>
    Effect.map(reachIn(actorId, work.project.id), ({ steps }) =>
      ticketAccess(steps, work.version, work.ticket),
    );
  /** What someone sees of a ticket as themselves, whoever makes the call. */
  const ownAccessOf = (work: Work, id: string) =>
    Effect.map(memberOf(id, work.project.id), (steps) =>
      ticketAccess(steps, work.version, work.ticket),
    );
  /** A step someone doesn't see is as good as missing, whatever they manage. */
  const requireSees = Effect.fnUntraced(function* (work: Work, step: Step, actorId: string) {
    if (!canSeeStep(yield* accessOf(work, actorId), work.ticket, step))
      return yield* new NotFound();
  });

  /** The step a run works on, while its automation is still attached there. */
  const loadAutomationStep = Effect.fnUntraced(function* (trigger: Trigger) {
    if (trigger.type !== "step") return yield* new NotFound();
    const work = yield* loadTicket(trigger.ticketId);
    const step = stepIn(work, trigger.stepId);
    if (step === null || !definitionOf(work, step).automationIds.includes(trigger.automationId))
      return yield* new NotFound();
    return { work, step };
  });
  /**
   * A step as a call of `actorId` reaches it: a run only what its grant's scope names, such as the
   * step a ticket's run works on, whatever its chat's origin says.
   */
  const loadStepFor = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    const loaded = yield* loadStep(stepId);
    const { run } = yield* callerOf(actorId);
    const { project, version, ticket } = loaded.work;
    if (!isInScope(run?.scope ?? null, project, version, ticket, loaded.step))
      return yield* new NotFound();
    return loaded;
  });
  /** Who claims an upload for a call of `actorId`: an agent's run only takes its own uploads. */
  const claimantOf = (actorId: string) =>
    Effect.map(callerOf(actorId), ({ run }) => ({ actor: actorId, executionId: run?.executionId }));
  const loadForCommand = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    const { work, step } = yield* loadStepFor(actorId, stepId);
    yield* requireSees(work, step, actorId);
    yield* requireOpen(work);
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
  /**
   * Finds the project for someone who manages it, as it stands once locked for a change of its
   * admins or members: what the change checks then holds until it commits.
   */
  const lockManaged = Effect.fnUntraced(function* (actorId: string, idOrSlug: string) {
    yield* projects.lock((yield* found(projects.getByIdOrSlug(idOrSlug))).id, "exclusive");
    return yield* loadManaged(actorId, idOrSlug);
  });

  const pairWithWorkflows = Effect.fnUntraced(function* (list: ReadonlyArray<Project>) {
    const byId = new Map((yield* workflows.list).map((workflow) => [workflow.id, workflow]));
    return list.flatMap((project) => {
      const workflow = byId.get(project.workflowId);
      return workflow === undefined ? [] : [{ project, workflow }];
    });
  });

  /** The step's runs as people see them listed: each phase's chat. */
  const stepRuns = (work: Work, step: Step) =>
    chatRepository.origins.listByTrigger({ ticketId: work.ticket.id, stepId: step.id });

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
    inputs: stepInputFields(stepsOf(work.version), work.ticket, definitionOf(work, step)).map(
      ({ source, field }) => ({ ...describeField(field), sourceStepId: source.stepDefinitionId }),
    ),
    fields: definitionOf(work, step).fields.map((field) => ({
      ...describeField(field),
      ...(isReviewedField(field) ? { isReviewed: true } : {}),
    })),
  });

  /** The first message of a phase on the step: the step, the phase's prompt, and what it answers. */
  const buildAutomationInput = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    phase: Pick<PhaseRequest, "prompt" | "stepContext">,
    handoff: Handoff | null,
    request: MentionRequest | null,
  ) {
    if (phase.stepContext === "on_demand") {
      const definition = definitionOf(work, step);
      return {
        text: [
          `You are working on "${definition.name}" of "${work.ticket.title}" in "${work.project.name}".`,
          phase.prompt,
          "Use step_get_fields to read the input and output values you need. The list below identifies the input and output fields available to you. Use step_propose_value for reviewed fields and step_set_field for other fields.",
          encodeCompactJson(listAutomationFields(work, step)),
          FOR_PEOPLE,
          handoff === null ? "" : formatHandoff(handoff),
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
        `Your automation: ${phase.prompt}. Other people and automations may work on this step at the same time. Do not wait for their work or unrelated fields and sub-steps to be complete.`,
        FOR_PEOPLE,
        handoff === null ? "" : formatHandoff(handoff),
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
  /**
   * The first message of a phase of a run on its step, written from the step as it is now, or why
   * the phase can't start there: a reason the step keeps, or null when there is nothing to keep. A
   * later phase starts only while the step is worked, with its agent's own step access and the
   * answer of the phase before.
   */
  const phaseMessage: StepRuns["phaseMessage"] = (phase) =>
    Effect.gen(function* (): Effect.fn.Return<
      Result.Result<InputPayload, AutomationSkipReason | null>
    > {
      const { trigger } = phase;
      const loaded = yield* Effect.option(loadAutomationStep(trigger));
      if (Option.isNone(loaded)) return Result.fail(null);
      const { work, step } = loaded.value;
      if (phase.phase > 1 && step.status.type !== "working") return Result.fail(null);
      if (!(yield* canRunOnSteps(phase.agentId, trigger.startedByActorId, work, step)))
        return Result.fail("automation_unavailable");
      const { handoff } = phase;
      const message = yield* buildAutomationInput(
        work,
        step,
        phase,
        handoff === null || handoff.answer === null ? null : { ...handoff, answer: handoff.answer },
        phase.request,
      );
      const input =
        phase.resultSchema === null
          ? message
          : { ...message, text: `${message.text}\n\n${resultInstruction(phase.resultSchema)}` };
      const refusal = inputRefusal(input, PromptService.format(input).length);
      if (refusal !== null)
        return Result.fail(SKIP_REASON_OF_CHAT_REFUSAL[refusal] ?? "automation_unavailable");
      return Result.succeed(input);
    }).pipe(Effect.orDie);
  /** Whether `actorId` may run the agent on `step`, which the agent must see itself. */
  const canRunOnSteps = Effect.fnUntraced(function* (
    agentId: string,
    actorId: string,
    work: Work,
    step: Step,
  ) {
    const [agent, access, agentCaps] = yield* Effect.all(
      [agents.get(agentId), ownAccessOf(work, agentId), capabilities.listForAgent(agentId)],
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
  /** Whoever runs a step's automation must be able to use its agent. */
  const requireStepAutomation = Effect.fnUntraced(function* (
    id: AutomationId,
    actorId: string,
    work: Work,
    step: Step,
  ) {
    const automation = yield* automations.get(id);
    if (automation === null || !(yield* canRunOnSteps(automation.agentId, actorId, work, step)))
      return yield* refuse("invalid_automations");
    return automation;
  });
  const runTitle = (work: Work, step: Step) =>
    `${work.ticket.title} · ${nameOf(work, step)}`.slice(0, 200).trim();
  /**
   * Whom a run on a step acts for: the people of the chain that caused it, then the step's
   * assignee when that is a person, so that each bounds what the run may do. The agents and
   * programs of that chain stay out: a step's agent may well run again on the next step. The
   * project answers for a run no person is in.
   */
  const runSenderOf = Effect.fnUntraced(function* (
    work: Work,
    cause: ReadonlyArray<Principal>,
    assignee: string | null,
  ) {
    const people = cause.filter(({ kind }) => kind === "user");
    const sender: ReadonlyArray<Principal> =
      assignee === null ||
      people.some(({ id }) => id === assignee) ||
      (yield* users.get(assignee)) === null
        ? people
        : [...people, { kind: "user", id: assignee }];
    return sender.length === 0 ? [{ kind: "project" as const, id: work.project.id }] : sender;
  });
  /** Everyone a run on a step acts for may use its agent there, and some person is among them. */
  const requireRunners = Effect.fnUntraced(function* (
    id: AutomationId,
    sender: ReadonlyArray<Principal>,
    work: Work,
    step: Step,
  ) {
    const people = sender.flatMap(({ kind, id }) => (kind === "user" ? [id] : []));
    if (people.length === 0) return yield* refuse("invalid_automations");
    for (const person of people) yield* requireStepAutomation(id, person, work, step);
  });
  /**
   * Starts a mentioned automation's run on a step its ticket no longer works on, outside the
   * ticket: it answers as the step stands, for whoever mentioned it with the step's assignee.
   */
  const startAnswerRun = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    automationId: AutomationId,
    actorId: string,
    request: MentionRequest,
  ) {
    const chain = yield* runSenderOf(work, [{ kind: "user", id: actorId }], step.assignee);
    yield* requireRunners(automationId, chain, work, step);
    return yield* automationRuns
      .start({
        automationId,
        input: {
          title: runTitle(work, step),
          trigger: {
            type: "step",
            ticketId: work.ticket.id,
            stepId: step.id,
            automationId,
            startedByActorId: actorId,
            isAutomatic: false,
          },
          text: null,
          request,
        },
        starter: {
          chain,
          scope: { projectId: work.project.id, ticketId: work.ticket.id, stepId: step.id },
        },
      })
      .pipe(
        Effect.catchTags({
          // Unavailable means someone it acts for no longer stands in the project: the person who
          // comments does, so that is the step's assignee.
          ProgramRefused: ({ reason }) =>
            refuse(reason === "unavailable" ? "assignee_left_project" : "invalid_automations"),
        }),
      );
  });
  /** Who sent a ticket's event: the last of its chain, a running chat's agent or the person. */
  const actorOfTurn = (turn: TurnContext) => {
    const actor = turn.sender?.at(-1);
    return actor === undefined
      ? Effect.die(new Error("The ticket's event has no sender."))
      : Effect.succeed(actor.id);
  };
  /** Who someone is to a ticket: a running chat acts with its chain, a person as themselves. */
  const senderOf = Effect.fnUntraced(function* (
    actorId: string,
  ): Effect.fn.Return<ReadonlyArray<Principal>, NotFound> {
    const chatId = Option.getOrUndefined(yield* Effect.serviceOption(CurrentActor))?.chatId;
    if (chatId === undefined) return [{ kind: "user", id: actorId }];
    const chat = yield* runtime.read(chatId);
    if (chat === null) return yield* new NotFound();
    return chat.grant.chain;
  });
  /**
   * The slot of the ticket's run whose agent asks, from the running chat it asks in: the same for
   * every request of that chat, so a repeated command sends the same event. Null for anyone else.
   */
  const slotOfAskingRun = Effect.fnUntraced(function* (ticketId: string) {
    const chatId = Option.getOrUndefined(yield* Effect.serviceOption(CurrentActor))?.chatId;
    const runId = chatId === undefined ? null : ((yield* runtime.read(chatId))?.parentId ?? null);
    const run = runId === null ? null : yield* runtime.read(runId);
    return run?.parentId === ticketId ? run.slot : null;
  });
  /** A ticket program's refusal as its command's: a repeated command id names another request. */
  const commandRefusal = (refusal: ProgramRefused) =>
    refusal.reason === "unavailable"
      ? Effect.fail(new NotFound())
      : refusal.reason === "parked"
        ? Effect.fail(refuse("ticket_parked"))
        : refusal.reason === "command_reused" || refusal.reason === "id_taken"
          ? Effect.fail(refuse("command_reused"))
          : Effect.die(refusal);
  const hostRefusal = ({ reason }: EffectRefused) =>
    isWorkflowRefused(reason) || isNotFound(reason) || isAccessDenied(reason)
      ? Effect.fail(reason)
      : Effect.die(reason);
  /**
   * Hands a ticket an event, in a turn of its execution, once per `commandId`: a repeated command
   * answers what the first did. Its host's refusal is the command's. Answers whether the ticket
   * took it, or that it is closed.
   */
  const deliverTicket = (
    ticketId: string,
    sender: ReadonlyArray<Principal>,
    event: ProgramEvent,
    commandId?: string,
  ) =>
    runtime
      .send({
        executionId: ticketId,
        event,
        sender,
        ...(commandId === undefined ? {} : { commandId }),
      })
      .pipe(
        Effect.catchTags({
          ProgramRefused: (refusal) =>
            refusal.reason === "not_running"
              ? Effect.succeed("closed" as const)
              : commandRefusal(refusal),
          EffectRefused: hostRefusal,
        }),
      );
  /**
   * Sends a step's command to its ticket. Its checks run in the turn that takes it, so a repeated
   * command finds the answer of the first rather than the step it changed. One the ticket didn't
   * take answers why, as far as the caller may know: a step they don't see is missing.
   */
  const sendStepCommand = Effect.fnUntraced(function* (
    actorId: string,
    stepId: string,
    event: ProgramEvent,
    commandId: string,
    unhandled: WorkflowRefused["reason"] = "step_not_actionable",
  ) {
    const ticket = yield* found(tickets.getByStepId(stepId));
    const sender = yield* senderOf(actorId);
    const disposition = yield* deliverTicket(ticket.id, sender, event, commandId);
    if (disposition === "applied") return;
    const { work, step } = yield* loadStep(stepId);
    yield* requireSees(work, step, actorId);
    return yield* refuse(disposition === "closed" ? "ticket_not_open" : unhandled);
  });
  /** The ticket's latest visit to a step: the one that is open, if any is. */
  const instanceOf = (work: Work, definitionId: string) => {
    const step = latestVisit(work.ticket, definitionId);
    return step === undefined
      ? Effect.die(new Error(`The ticket never entered step ${definitionId}.`))
      : Effect.succeed(step);
  };
  /**
   * The runs the step starts for `trigger`, each acting for `cause`, whoever made
   * the step start them, with the step's assignee; why each that can't start didn't stays on the
   * step, which the caller saves.
   */
  const automaticRuns = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    trigger: "step_entry" | "entry_automations_finished",
    cause: ReadonlyArray<Principal>,
    at: DateTime.Utc,
  ) {
    const raised: Array<RaisedEvent> = [];
    const skipped: Array<{
      readonly automationId: AutomationId;
      readonly reason: AutomationSkipReason;
      readonly at: DateTime.Utc;
    }> = [];
    const definition = definitionOf(work, step);
    for (const automationId of definition.automationIds) {
      if (automationTriggerOf(definition, automationId) !== trigger) continue;
      const { assignee } = step;
      if (assignee === null) {
        skipped.push({ automationId, reason: "no_assignee", at });
        continue;
      }
      const sender = yield* runSenderOf(work, cause, assignee);
      const isAvailable = yield* Effect.isSuccess(requireRunners(automationId, sender, work, step));
      if (!isAvailable) {
        skipped.push({ automationId, reason: "automation_unavailable", at });
        continue;
      }
      yield* record("workflows.runStepAutomation", assignee, targetOf(work, step), {
        automationId,
        isAutomatic: true,
      });
      raised.push({
        type: START_RUN,
        payload: {
          step: step.stepDefinitionId,
          automation: automationId,
          isMention: false,
          request: null,
          isAutomatic: true,
          startedBy: assignee,
        },
        sender,
      });
    }
    if (skipped.length > 0)
      putStep(work, {
        ...step,
        skippedAutomations: [...(step.skippedAutomations ?? []), ...skipped],
      });
    return raised;
  });
  /**
   * The values of the steps some condition of the ticket's chart reads, as they are now: what a
   * script calculated stands in for the fields it writes.
   */
  const readFieldsOf = Effect.fnUntraced(function* (work: Work) {
    const keys = keysOfReadFields(work.version.chart);
    return yield* Effect.forEach(
      work.ticket.steps.filter((step) => isLive(step) && keys.has(viewKey(step.stepDefinitionId))),
      Effect.fnUntraced(function* (step) {
        const definition = definitionOf(work, step);
        const calculated =
          definition.calculator?.kind === "script"
            ? yield* scripts.readValues(work.ticket, definition)
            : null;
        const values =
          calculated === null ? step.values : applyScriptResultValues(step.values, calculated);
        return { type: FIELDS, payload: { step: step.stepDefinitionId, values } };
      }),
    );
  });
  const isStepMember = (work: Work, step: Step, userId: string) =>
    Effect.map(memberOf(userId, work.project.id), (steps) =>
      steps.has(topLevelStep(work.ticket, step).stepDefinitionId),
    );
  /**
   * Enters a step without its sub-steps, which its chart enters after it: it goes to whoever had it
   * last, else to its default assignee, whoever started the ticket or `inherited`, the first who is
   * a member. A step entered again goes on from what its last visit left, files included.
   */
  const enterOne = Effect.fnUntraced(function* (
    work: Work,
    definition: StepDefinition,
    parent: Step | null,
    { inherited, arrival }: { readonly inherited: string | null } & Pick<Step, "arrival">,
    actorId: string | null,
    at: DateTime.Utc,
  ) {
    const previous = latestVisit(work.ticket, definition.id);
    const stepDefinitionId =
      parent === null ? definition.id : topLevelStep(work.ticket, parent).stepDefinitionId;
    const candidates = [
      previous?.assignee,
      work.project.defaultAssignees[definition.id],
      work.ticket.creatorUserId,
      inherited,
    ].flatMap((userId) => userId ?? []);
    const assignee = yield* Effect.findFirst(candidates, (userId) =>
      Effect.map(memberOf(userId, work.project.id), (steps) => steps.has(stepDefinitionId)),
    );
    const step = Step.make({
      stepDefinitionId: definition.id,
      status: { type: "working", at },
      parentStepId: parent?.id ?? null,
      assignee: Option.getOrNull(assignee),
      values: defaultValues(ownFields(definition)),
      ...(previous === undefined ? {} : carriedVisit(previous)),
      ...(arrival === undefined ? {} : { arrival }),
    });
    putStep(work, step);
    if (previous !== undefined) yield* files.moveToStep(previous.id, step.id);
    yield* notify({ kind: "to_do", to: step.assignee, project: work.project, step, actorId });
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
      const inputs = stepInputFields(
        stepsOf(work.version),
        work.ticket,
        definitionOf(work, step),
      ).map(({ source, field }) => {
        const shown = read.get(source.id) ?? withOpenCandidates(stepsOf(work.version), source);
        read.set(source.id, shown);
        return { source: shown, field };
      });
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
      const first = version === null ? undefined : stepsOf(version)[0];
      if (ticketStartRefusal(memberSteps, project, version) !== null || !version || !first)
        continue;
      const workflow = yield* found(workflows.get(project.workflowId));
      startable.push({
        ...project,
        workflowName: workflow.name,
        ...(first.titlePlaceholder ? { titlePlaceholder: first.titlePlaceholder } : {}),
        providedInputs: first.providedInputs,
        steps: stepsOf(version).flatMap((step, index) =>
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
          (automationId) => automationTriggerOf(first, automationId) === "step_entry",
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
      columns: stepsOf(version).filter((step) => steps.has(step.id)),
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
        const automation = yield* automations.get(edit.automationId);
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

  /** The workflow after the edits, refused when they don't fit it or its tickets couldn't run it. */
  const editedBy = Effect.fnUntraced(function* (
    definition: WorkflowDefinition,
    edits: ReadonlyArray<WorkflowEdit>,
    usedStepIds: ReadonlyArray<string>,
  ) {
    const edited = applyWorkflowEdits(definition, edits, usedStepIds);
    if (edited === null) return yield* refuse("invalid_edit");
    const problem = definitionProblem(edited);
    if (problem !== null)
      return yield* new WorkflowRefused({ reason: "invalid_chart", detail: problem });
    if (!hasValidInputs(stepsOf(edited))) return yield* refuse("invalid_input");
    return edited;
  });

  const createWorkflow = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"createWorkflow">,
  ) {
    const definition = yield* editedBy(linearWorkflow([]), input.edits ?? [], []);
    const steps = stepsOf(definition);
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
      ...definition,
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
    const definition = yield* editedBy(
      latest,
      input.edits,
      versions.flatMap((version) => stepIds(stepsOf(version))),
    );
    const { chart, events, views } = definition;
    const steps = stepsOf(definition);
    if (!(yield* scripts.validate(steps, workflow))) return yield* refuse("invalid_calculator");
    yield* requireAttachable(actorId, workflow, input.edits, steps);
    yield* bindExportTemplates(actorId, workflow.id, steps);
    const saved: WorkflowVersion =
      latest.isFrozen && !isLayoutChangeOnly(latest, definition)
        ? {
            id: generateId(),
            workflowId: workflow.id,
            number: latest.number + 1,
            revision: 0,
            isFrozen: false,
            chart,
            events,
            views,
          }
        : { ...latest, revision: latest.revision + 1, chart, events, views };
    yield* workflows.versions.save(saved);
    // Tickets use the current presentation of the same fields and calculator.
    const layouts = changedLayouts(latest.views, views);
    const presentation = changedCalculatorPresentation(latest.views, views);
    if (layouts.size > 0 || presentation.size > 0) {
      for (const version of versions) {
        if (version.id !== saved.id)
          yield* workflows.versions.save({
            ...version,
            views: setCalculatorPresentation(setLayouts(version.views, layouts), presentation),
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
    const project = yield* lockManaged(actorId, input.projectId);
    const version = yield* found(workflows.versions.get(input.versionId));
    if (version.workflowId !== project.workflowId) return yield* new NotFound();
    if (project.isArchived) return yield* refuse("project_archived");
    const workflow = yield* found(workflows.get(project.workflowId));
    if (workflow.isArchived) return yield* refuse("workflow_archived");
    if (version.revision !== input.revision) return yield* refuse("stale_draft");
    if (stepsOf(version).length === 0) return yield* refuse("no_steps");
    if (!(yield* scripts.validate(stepsOf(version), workflow)))
      return yield* refuse("invalid_calculator");
    // Checked in the adoption's own transaction, so no step is adopted without someone to do it.
    const members = yield* projects.members.listForProject(project.id);
    for (const step of stepsOf(version)) {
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
    const project = yield* lockManaged(actorId, projectId);
    if (changes.stepHistoryAccess !== undefined) {
      const versions = yield* versionsOf(project.workflowId);
      if (
        changes.stepHistoryAccess.some(
          (entry) => !versions.some((version) => isPreviousStep(stepsOf(version), entry)),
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
    // An admin who leaves may stand nowhere else in the project: their tasks there fail now.
    for (const id of project.adminUserIds)
      if (!adminUserIds.includes(id)) yield* runtime.failStrandedTasks(id);
    yield* record(
      "workflows.updateProject",
      actorId,
      { projectId: project.id },
      { changed: Object.keys(changes) },
    );
    yield* tickets.publishChange(project.id);
  }, transaction);

  /**
   * A step of any version of the project's workflow: membership outlives the versions. A change
   * of membership `load`s the project locked.
   */
  const loadMembership = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"addStepMember">,
    load: typeof loadManaged,
  ) {
    const project = yield* load(actorId, input.projectId);
    const versions = yield* versionsOf(project.workflowId);
    if (!versions.some((version) => stepsOf(version).some((step) => step.id === input.stepId)))
      return yield* new NotFound();
    // `loadManaged` also finds a project by its slug: from here on, its id.
    return { ...input, projectId: project.id };
  });

  const addStepMember = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"addStepMember">,
  ) {
    const member = yield* loadMembership(actorId, input, lockManaged);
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
    const member = yield* loadMembership(actorId, input, lockManaged);
    if ((yield* stepAssignments(member)).length > 0) return yield* refuse("member_assigned");
    yield* projects.members.remove(member);
    // A task they can no longer act on fails now rather than wait for them.
    yield* runtime.failStrandedTasks(member.userId);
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
    const member = yield* loadMembership(actorId, input, loadManaged);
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
    const { steps, scope } = yield* reachIn(actorId, input.projectId);
    // A run held to a ticket or step starts no other.
    if (scope !== null && !isWholeProjectScope(scope, input.projectId))
      return yield* new NotFound();
    const project = yield* found(projects.get(input.projectId));
    const version = yield* adoptedOf(project);
    const refusal = ticketStartRefusal(steps, project, version);
    const first = version === null ? undefined : stepsOf(version)[0];
    if (refusal !== null || version === null || first === undefined)
      return yield* refuse(refusal ?? "not_adopted");
    return yield* openTicket("workflows.startTicket", actorId, project, version, first, input);
  }, transaction);

  /**
   * Opens a ticket as an execution of its workflow's program: its first turn writes the ticket and
   * enters the first step with what it was given.
   */
  const openTicket = Effect.fnUntraced(function* (
    command: TicketInput["command"],
    actorId: string,
    project: Project,
    version: WorkflowVersion,
    first: StepDefinition,
    input: Pick<Payload<"startTicket">, "title" | "description" | "values" | "commandId">,
  ) {
    const values = input.values ?? {};
    const provided = first.providedInputs.map(({ field }) => field);
    const problem = valuesProblem(provided, values);
    if (problem !== null)
      return yield* new WorkflowRefused({ reason: "invalid_field_value", detail: problem });
    if (!hasRequiredInputs(first, values)) return yield* refuse("required_input_missing");
    const workflow = yield* found(workflows.get(project.workflowId));
    const sender = yield* senderOf(actorId);
    // The command names its ticket, so a repeated one finds the ticket the first opened.
    const ticketId = idOfCommand(sender, input.commandId);
    yield* runtime
      .start({
        executionId: ticketId,
        programId: workflow.id,
        version: yield* programs.ensure(ticketPublication(workflow, version)),
        input: ticketInput({
          workflowVersionId: version.id,
          title: input.title,
          description: (input.description ?? "").trim(),
          creatorUserId: actorId,
          values,
          command,
        }),
        starter: ticketStarter({ id: ticketId, projectId: project.id }),
        sender,
        commandId: input.commandId,
      })
      .pipe(Effect.catchTags({ ProgramRefused: commandRefusal, EffectRefused: hostRefusal }));
    const ticket = yield* found(tickets.get(ticketId));
    return { ticketId, stepId: latestVisit(ticket, first.id)!.id };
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
      ...linearWorkflow(supportSteps),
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
    // A repeated request makes the start the first made, which its receipt answers: its rows are
    // named from the command, and it carries the copy of the step the first uploaded.
    const sender = yield* senderOf(actorId);
    const rows = (input.attachmentIds ?? []).map((id, at) => ({
      rowId: idOfCommand(sender, `${input.commandId}.${at}`),
      id,
    }));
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
      const earlier = yield* runtime.read(idOfCommand(sender, input.commandId));
      const copied =
        earlier === null
          ? undefined
          : decodeTicketInput(earlier.input).values[SUPPORT_BOARD.stepField];
      if (typeof copied === "string") values[SUPPORT_BOARD.stepField] = copied;
      else {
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
    }
    return yield* transaction(
      Effect.gen(function* () {
        const project = yield* supportBoard();
        const version = yield* adoptedOf(project);
        const first = version === null ? undefined : stepsOf(version)[0];
        if (version === null || first === undefined) return yield* refuse("not_adopted");
        return yield* openTicket("workflows.fileSupportRequest", actorId, project, version, first, {
          title: supportRequestTitle(input.problem),
          description: input.problem,
          values,
          commandId: input.commandId,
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
    const reason = input.reason?.trim();
    // Every step state takes CANCEL: a ticket that didn't is closed.
    const disposition = yield* deliverTicket(
      work.ticket.id,
      yield* senderOf(actorId),
      { type: "CANCEL", payload: { reason: reason ? reason : null } },
      input.commandId,
    );
    if (disposition !== "applied") return yield* refuse("ticket_not_open");
  });

  type RecordInterests = Map<string, Set<string>>;

  /** The step view as it is sent: without its ticket's steps. */
  const sentStepView = <V extends { readonly ticket: Ticket }>(view: V) => ({
    ...view,
    ticket: { ...view.ticket, steps: [] },
  });

  const readStep = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    const { work } = yield* loadStepFor(actorId, stepId);
    return yield* getStep(actorId, work.ticket.id, stepId);
  }, transaction);

  /** The step a request reaches when it comes from a run its grant holds on that step. */
  const loadStepChatStep = Effect.fnUntraced(function* (actorId: string, stepId: string) {
    if ((yield* callerOf(actorId)).run?.scope.stepId !== stepId)
      return yield* new AccessDenied({
        message: "Only a chat held on the step changes its scripts.",
      });
    const { work, step } = yield* loadStepFor(actorId, stepId);
    yield* requireSees(work, step, actorId);
    return { work, step };
  });
  /**
   * Whether everyone a call of `actorId` acts for may manage `agent`, as reading and changing its
   * files takes: the person, or every person in an agent run's chain.
   */
  const isManagedByCaller = Effect.fnUntraced(function* (actorId: string, agent: Agent) {
    const actors = yield* Effect.forEach((yield* callerOf(actorId)).actorIds, users.get);
    const people = actors.filter((user) => user !== null);
    return (
      people.length > 0 && people.every(({ id, role }) => canManage(agent, { userId: id, role }))
    );
  });
  /**
   * The agents holding the step's calculation and file export scripts, with what each does, of
   * those everyone a call of `actorId` acts for may manage.
   */
  const stepScriptAgents = Effect.fnUntraced(function* (actorId: string, work: Work, step: Step) {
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
      if (agent === null || !(yield* isManagedByCaller(actorId, agent))) continue;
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
      scripts: (yield* stepScriptAgents(actorId, work, step)).map(({ agent, uses }) => ({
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
    const held = (yield* stepScriptAgents(actorId, work, step)).find(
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
    // Only the file changes, on the agent as it stands under its write lock, so a change committed
    // meanwhile, such as to its instructions, stays.
    yield* agents
      .modify(
        held.agent.id,
        Effect.fnUntraced(function* (current) {
          if (current.files[input.path] !== before)
            return yield* refuse(
              `${input.path} changed since this edit read it: read it again with get_scripts.`,
            );
          const files = { ...current.files, [input.path]: content };
          if (
            (held.uses.includes("calculation") && readScriptCalculator(files) === null) ||
            (held.uses.includes("export") && readScriptExport(files) === null)
          )
            return yield* refuse(
              `After this change ${input.path} no longer describes a valid script.`,
            );
          return { ...current, files, updatedAt: yield* DateTime.now };
        }),
      )
      .pipe(Effect.catchTags({ AgentRefused: () => refuse("The agent couldn't be saved.") }));
    yield* record("workflows.editStepScript", actorId, targetOf(work, step), {
      agentId: held.agent.id,
      path: input.path,
    });
    yield* tickets.publishChange();
  }, transaction);

  const readStepFields = Effect.fnUntraced(function* (
    actorId: string,
    query: Payload<"getStepFields">,
  ) {
    const { work, step } = yield* loadStepFor(actorId, query.stepId);
    yield* requireSees(work, step, actorId);
    const definition = definitionOf(work, step);
    const inputFields = stepInputFields(stepsOf(work.version), work.ticket, definition);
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
    const inputs = stepInputFields(stepsOf(work.version), work.ticket, definition);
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
        buildStepFieldViews(work, withOpenCandidates(stepsOf(work.version), step)),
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
      subSteps: childSteps(work.ticket, stepsOf(work.version), step).map((child) => ({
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
    let reach: Effect.Success<ReturnType<typeof reachIn>>;
    if (loadedTicket !== undefined) {
      [work, actor, reach] = yield* Effect.all(
        [workOf(loadedTicket), actorEffect, reachIn(actorId, loadedTicket.projectId)],
        { concurrency: "unbounded" },
      ).pipe(Effect.withSpan("perf.ticketAndActor"));
    } else {
      [work, actor] = yield* Effect.all([loadTicket(ticketId), actorEffect], {
        concurrency: "unbounded",
      }).pipe(Effect.withSpan("perf.ticketAndActor"));
      reach = yield* reachIn(actorId, work.project.id).pipe(Effect.withSpan("perf.memberSteps"));
    }
    const step = stepIn(work, stepId);
    const access = ticketAccess(reach.steps, work.version, work.ticket);
    // A run's scope bounds the steps it reads, the ones it switches to included.
    const isReached = (other: Step) =>
      isInScope(reach.scope, work.project, work.version, work.ticket, other);
    if (step === null || access === null || !isReached(step)) return yield* new NotFound();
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
      : forwardedFieldIds(stepsOf(work.version), step.stepDefinitionId);
    const visibleProposals = isCompleted
      ? []
      : (step.proposals ?? []).filter(({ fieldKey }) => !forwarded.has(fieldKey));
    const navSteps = work.ticket.steps.filter(
      (other) =>
        other.parentStepId === null &&
        isReached(other) &&
        (canSeeStep(access, work.ticket, other) || canBrowseHistory(work, access, other)),
    );
    const otherRootSteps =
      access.type === "all"
        ? work.ticket.steps.filter((other) => other.parentStepId === null && isReached(other))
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
    } = yield* Effect.all(
      {
        snapshot: (isCompleted ? tickets.completedSteps.get(step.id) : Effect.succeed(null)).pipe(
          Effect.withSpan("perf.snapshot"),
        ),
        liveContents: (isCompleted ? Effect.succeed(null) : stepContents(work, step)).pipe(
          Effect.withSpan("perf.liveContents"),
        ),
        runningStepIds: (navSteps.some((other) => other.status.type === "working")
          ? chatRepository.origins.runningStepIds(work.ticket.id)
          : Effect.succeed(new Set<string>())
        ).pipe(Effect.withSpan("perf.runningStepIds")),
        historyWithAutomations: commandLog.listForStep(work.ticket.id, step.id).pipe(
          Effect.flatMap((history) =>
            automations
              .listByIds([
                ...new Set(
                  history.flatMap(({ details }) =>
                    isAutomationId(details.automationId) ? [details.automationId] : [],
                  ),
                ),
              ])
              .pipe(Effect.map((historyAutomations) => ({ history, historyAutomations }))),
          ),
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
    const liveAutomationSet = new Set(liveAutomationIds);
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
      isCompletedByDone: completingEvent(work.version, step.stepDefinitionId) === DONE,
      events: stepEvents(work.version, step.stepDefinitionId),
      parents: parents.map((parent) => ({ id: parent.id, name: nameOf(work, parent) })),
      // Candidates a later step's calculation takes go on unreviewed: nobody approves them here.
      proposals,
      // A completed step read through history access lists its runs, without running any.
      automations: attachedAutomations.map((id) => {
        const canRun = isRunnable && liveAutomationSet.has(id);
        // A step's runs are all started on it.
        const runs = stepAutomationRuns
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
          id,
          runs,
          runLabel: canRun ? (runs.length === 0 ? ("Run" as const) : ("Run again" as const)) : null,
          canStop: canRun && runs[0]?.status === "running",
          isMentionable:
            liveAutomationSet.has(id) && automationTriggerOf(stepDef, id) === "mention",
        };
      }),
    };
  });

  /**
   * Refused unless the collection `field` links holds each of `keys`, and `actorId` reads it. Each
   * record stays locked until the ticket's turn commits, so a delete can't take it meanwhile.
   */
  const requireRecords = Effect.fnUntraced(function* (
    actorId: string,
    field: Extract<Field, { type: "records" }>,
    keys: ReadonlyArray<string>,
  ) {
    yield* collectionAccess.requireReadable(actorId, field.collectionId);
    for (const key of keys) {
      if ((yield* collectionRecords.lock(field.collectionId, key, "link")) === null)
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
    const input = stepInputFields(stepsOf(work.version), work.ticket, definition).find(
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
  });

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
  });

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
  });

  const proposeStepField = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"proposeStepField">,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireWorkingStep(work, step);
    yield* guardCalculatedField(work, step, input.fieldKey);
    const field = yield* resolveField(work, step, input.fieldKey);
    const inputs = stepInputFields(stepsOf(work.version), work.ticket, definitionOf(work, step));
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
    const { stepId: _, commandId: __, ...proposed } = input;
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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

  /**
   * A member, or an automation's run on its step, confirms an entry. A step done once approved
   * completes with the confirmation that leaves none pending, when it can: one that can't yet,
   * such as when the next step can't start, stays open.
   */
  const confirmRecordEntry = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"confirmRecordEntry">,
    turn: TurnContext,
  ) {
    const { work, step } = yield* loadForCommand(actorId, input.stepId);
    yield* requireActionable(step);
    const definition = definitionOf(work, step);
    const reviewed = withConfirmedRecordEntry(definition.fields, step, input);
    if (typeof reviewed === "string")
      return yield* new WorkflowRefused({ reason: "invalid_record_review", detail: reviewed });
    putStep(work, reviewed);
    yield* save(work);
    yield* record("workflows.confirmRecordEntry", actorId, targetOf(work, step), {
      fieldKey: `${input.groupFieldId}.${input.rowId}`,
    });
    const isDone =
      definition.isDoneWhenApproved === true &&
      recordReviewsOf(definition.fields, reviewed).every(({ entries }) =>
        entries.every(({ isConfirmed }) => isConfirmed),
      );
    return isDone
      ? [
          {
            type: completingEvent(work.version, step.stepDefinitionId),
            payload: {
              step: step.stepDefinitionId,
              keep: yield* slotOfAskingRun(turn.execution.id),
              reason: null,
            },
          },
        ]
      : [];
  });

  /** Sends an event that leads the ticket on from a step, such as DONE or the workflow's own. */
  const leadOn = Effect.fnUntraced(function* (
    actorId: string,
    { stepId, commandId }: Payload<"markStepDone">,
    event: string,
    reason: string | null,
  ) {
    const { work, step } = yield* loadStepFor(actorId, stepId);
    // An agent moves a ticket only as one of its runs, which finishes its phase instead of
    // stopping.
    const keep = yield* slotOfAskingRun(work.ticket.id);
    if (
      (yield* agents.get(actorId)) !== null &&
      (keep === null ||
        !(yield* capabilities.listForAgent(actorId)).some(
          ({ id }) => id === STEP_COMPLETION_CAPABILITY_ID,
        ))
    )
      return yield* new AccessDenied({
        message: "Step completion requires a member or an authorized step automation.",
      });
    const isCompletion = event === completingEvent(work.version, step.stepDefinitionId);
    yield* sendStepCommand(
      actorId,
      stepId,
      { type: event, payload: { step: step.stepDefinitionId, keep, reason } },
      commandId,
      isCompletion && isActionable(step) ? "step_incomplete" : "step_not_actionable",
    );
    // A person who works the next step's calculation goes on to it.
    const after = yield* loadTicket(work.ticket.id);
    const next = step.parentStepId === null ? currentStep(after.ticket) : null;
    const isCalculating =
      next !== null &&
      definitionOf(after, next).calculator !== undefined &&
      (yield* agents.get(actorId)) === null &&
      (yield* isStepMember(after, next, actorId));
    return { nextStepId: isCalculating ? next.id : null };
  });

  const markStepDone = (actorId: string, input: Payload<"markStepDone">) =>
    leadOn(actorId, input, DONE, null);

  const sendStepEvent = Effect.fnUntraced(function* (
    actorId: string,
    { event, reason, ...input }: Payload<"sendStepEvent">,
  ) {
    const { work, step } = yield* loadStepFor(actorId, input.stepId);
    const sent = stepEvents(work.version, step.stepDefinitionId).find(
      (each) => each.event === event,
    );
    if (sent?.isReasonRequired === true && reason === undefined)
      return yield* refuse("reason_required");
    return yield* leadOn(actorId, input, event, reason ?? null);
  });

  const setStepAssignee = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"setStepAssignee">,
  ) {
    const { work, step } = yield* loadStep(input.stepId);
    // Shared with other assignments: a member's removal waits for this one, or is seen by it.
    yield* projects.lock(work.project.id, "shared");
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
  });

  const blockStep = Effect.fnUntraced(function* (actorId: string, input: Payload<"blockStep">) {
    const { step } = yield* loadStepFor(actorId, input.stepId);
    const reason = yield* requireReason(input.reason);
    yield* sendStepCommand(
      actorId,
      step.id,
      { type: "BLOCK", payload: { step: step.stepDefinitionId, reason } },
      input.commandId,
    );
  });

  const unblockStep = Effect.fnUntraced(function* (
    actorId: string,
    { stepId, commandId }: Payload<"unblockStep">,
  ) {
    const { step } = yield* loadStepFor(actorId, stepId);
    yield* sendStepCommand(
      actorId,
      step.id,
      { type: "UNBLOCK", payload: { step: step.stepDefinitionId } },
      commandId,
    );
  });

  const commentOnStep = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"commentOnStep">,
  ) {
    // Anyone who reads a step comments on it, also once it is done.
    const { work, step } = yield* loadStepFor(actorId, input.stepId);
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
    const commentId = idOfCommand(yield* senderOf(actorId), input.commandId);
    const saved = yield* tickets.insertComment(work.ticket.id, {
      id: commentId,
      author: actorId,
      body: input.body,
      ...(input.translations === undefined ? {} : { translations: input.translations }),
      createdAt: yield* DateTime.now,
      stepId: step.id,
    });
    // A repeated command posted its comment, and started what it mentions, the first time.
    if (saved === "repeated") return;
    if (saved === "taken") return yield* refuse("command_reused");
    yield* record("workflows.commentOnStep", actorId, targetOf(work, step), { commentId });
    // Only a person's comment starts a run, so that no run answers another.
    if (author === null) return;
    const request = {
      author: author.displayName,
      isAssignee: step.assignee === actorId,
      isClosed: false,
      body: input.body,
    };
    for (const automationId of definitionOf(work, step).automationIds) {
      if (automationTriggerOf(definitionOf(work, step), automationId) !== "mention") continue;
      const automation = yield* automations.get(automationId);
      if (automation === null || !mentions(input.body, automation.title)) continue;
      // A step its ticket works on runs it as its own; another answers outside the ticket.
      const disposition =
        work.ticket.status.type === "open" && isActionable(step)
          ? yield* deliverTicket(work.ticket.id, yield* senderOf(actorId), {
              type: "RUN",
              payload: {
                step: step.stepDefinitionId,
                automation: automationId,
                isMention: true,
                request,
              },
            })
          : "closed";
      if (disposition === "applied") continue;
      yield* startAnswerRun(work, step, automationId, actorId, { ...request, isClosed: true });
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
      ...(yield* claimantOf(actorId)),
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
  });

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
            : (findStep(stepsOf(version), summary.stepDefinitionId)?.step.name ?? null),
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
    // Every project is locked, then read again: a change of its admins waits, or is seen here.
    for (const { id } of yield* projects.list) yield* projects.lock(id, "shared");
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
    // In the deactivation's transaction, which wrote their user row, as a task's start reads it.
    yield* runtime.failStrandedTasks(userId);
  });

  const loadAutomation = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"runStepAutomation">,
  ) {
    const loaded = yield* loadStepFor(actorId, input.stepId);
    if (!definitionOf(loaded.work, loaded.step).automationIds.includes(input.automationId))
      return yield* new NotFound();
    return loaded;
  });
  const runStepAutomation = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"runStepAutomation">,
  ) {
    const { step } = yield* loadAutomation(actorId, input);
    yield* sendStepCommand(
      actorId,
      step.id,
      {
        type: "RUN",
        payload: {
          step: step.stepDefinitionId,
          automation: input.automationId,
          isMention: false,
          request: null,
        },
      },
      input.commandId,
    );
  });
  const stopStepAutomation = Effect.fnUntraced(function* (
    actorId: string,
    input: Payload<"stopStepAutomation">,
  ) {
    const { step } = yield* loadAutomation(actorId, input);
    yield* sendStepCommand(
      actorId,
      step.id,
      {
        type: "STOP_RUN",
        payload: { step: step.stepDefinitionId, automation: input.automationId },
      },
      input.commandId,
    );
  });
  /** A step's inputs name other steps and their fields, which its members don't get to know. */
  const withoutInputs = (step: StepDefinition): StepDefinition =>
    new StepDefinition({ ...step, inputs: [], subSteps: step.subSteps.map(withoutInputs) });
  /**
   * A project with its adopted workflow, as a call of `actorId` finds it: with the steps it reaches
   * there (`reachIn`), one at least.
   */
  const loadProjectFor = Effect.fnUntraced(function* (actorId: string, projectId: string) {
    const [project, reach] = yield* Effect.all(
      [projects.get(projectId), reachIn(actorId, projectId)],
      { concurrency: "unbounded" },
    );
    if (project === null || project.isArchived || reach.steps.size === 0)
      return yield* new NotFound();
    return { project, adopted: yield* found(adoptedOf(project)), ...reach };
  });
  const getProjectWorkflow = Effect.fnUntraced(function* (actorId: string, projectId: string) {
    const { project, adopted, steps, scope } = yield* loadProjectFor(actorId, projectId);
    // A run held on a step sees the workflow as a person on that step does: that step alone.
    const held = scope?.stepId === undefined ? null : yield* loadStep(scope.stepId);
    const heldId =
      held === null ? null : topLevelStep(held.work.ticket, held.step).stepDefinitionId;
    return {
      projectId: project.id,
      name: project.name,
      steps: stepsOf(adopted)
        .filter((step) => steps.has(step.id) && (heldId === null || step.id === heldId))
        .map(withoutInputs),
    };
  });
  /**
   * A ticket as a call sees it, `access` within its run's `scope`: without the steps it hides, or
   * null when it shows none.
   */
  const visibleTicket = (ticket: Ticket, access: TicketAccess, scope: Scope | null) => {
    const shown = intersectTicketAccess(access, scopedAccess(scope, ticket));
    return shown === null
      ? null
      : { ...ticket, steps: ticket.steps.filter((step) => canSeeStep(shown, ticket, step)) };
  };
  const listTickets = Effect.fnUntraced(function* (actorId: string, input: Payload<"listTickets">) {
    const { project, steps, scope } = yield* loadProjectFor(actorId, input.projectId);
    const versions = yield* versionsOf(project.workflowId);
    const visible = (yield* tickets.listForProject(project.id, input.query ?? "")).flatMap(
      (ticket) => {
        const version = versions.find(({ id }) => id === ticket.workflowVersionId);
        const shown =
          version === undefined
            ? null
            : visibleTicket(ticket, ticketAccess(steps, version, ticket), scope);
        return shown === null ? [] : [shown];
      },
    );
    return { total: visible.length, tickets: visible.slice(0, 100) };
  });
  const getTicket = Effect.fnUntraced(function* (actorId: string, input: Payload<"getTicket">) {
    const work = yield* loadTicket(input.ticketId);
    const { steps, scope } = yield* reachIn(actorId, work.project.id);
    const shown = visibleTicket(work.ticket, ticketAccess(steps, work.version, work.ticket), scope);
    if (shown === null) return yield* new NotFound();
    return shown;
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
  // The ticket's host: what its chart's effects do, each inside the turn that takes its event.

  const open = Effect.fnUntraced(function* (turn: TurnContext) {
    const input = decodeTicketInput(turn.execution.input);
    yield* tickets.insert({
      id: turn.execution.id,
      projectId: turn.execution.grant.scope.projectId!,
      workflowVersionId: input.workflowVersionId,
      title: input.title,
      description: input.description,
      status: { type: "open" },
      creatorUserId: input.creatorUserId,
      steps: [],
      createdAt: turn.now,
    });
    return [];
  });
  /**
   * Enters a step as its chart arrives there, a parent before its sub-steps, and answers the runs
   * the project starts on it. The first step takes what the ticket was given, and its history
   * starts with the ticket's creation; a later one what its calculation already has. A top step
   * calculates its inputs when no result has them yet.
   */
  const enter = Effect.fnUntraced(function* (
    { step: definitionId, event, from, reason }: typeof EnterStep.Type,
    turn: TurnContext,
  ) {
    const work = yield* loadTicket(turn.execution.id);
    // Shared with other assignments: a member's removal waits for this one, or is seen by it.
    yield* projects.lock(work.project.id, "shared");
    const node = stepNodes(stepsOf(work.version)).find(({ step }) => step.id === definitionId)!;
    const parent = node.parentId === null ? null : yield* instanceOf(work, node.parentId);
    const isFirst = work.ticket.steps.length === 0;
    if (!isFirst && parent === null) {
      const refusal = stepEntryRefusal(stepsOf(work.version), work.ticket, node.step);
      if (refusal !== null) return yield* refuse(refusal);
    }
    const inherited = parent?.assignee ?? occupiedStep(work.ticket)?.assignee ?? null;
    const actorId = turn.sender?.at(-1)?.id ?? null;
    const own = event === null ? undefined : work.version.events[event];
    const source = from === null ? undefined : latestVisit(work.ticket, from);
    const arrival =
      own === undefined || source === undefined
        ? undefined
        : { label: own.label, reason, fromStepId: source.id, actorId };
    let step = yield* enterOne(
      work,
      node.step,
      parent,
      { inherited, ...(arrival === undefined ? {} : { arrival }) },
      actorId,
      turn.now,
    );
    if (isFirst) {
      const input = decodeTicketInput(turn.execution.input);
      const creator = yield* actorOfTurn(turn);
      const provided = node.step.providedInputs.map(({ field }) => field);
      for (const fieldKey of fileKeys(provided, input.values)) {
        const id = input.values[fieldKey];
        if (!isAttachmentId(id)) return yield* refuse("invalid_attachment");
        const claimed = yield* files.claimForStep({
          id,
          ...(yield* claimantOf(creator)),
          stepId: step.id,
          fieldKey,
        });
        if (claimed === null) return yield* new NotFound();
        if (claimed.sizeBytes === 0) return yield* refuse("invalid_attachment");
      }
      step = { ...step, values: { ...step.values, ...input.values } };
      yield* record(input.command, creator, targetOf(work, step));
    } else if (parent === null && node.step.calculator?.kind === "script") {
      const values = yield* scripts.readValues(work.ticket, node.step);
      if (values !== null) step = { ...step, values: applyScriptResultValues(step.values, values) };
    }
    putStep(work, step);
    const raised = [
      ...(yield* readFieldsOf(work)),
      ...(yield* automaticRuns(work, step, "step_entry", turn.sender ?? [], turn.now)),
    ];
    yield* save(work);
    return parent === null
      ? [...raised, ...(yield* scripts.refresh(work.ticket, work.version))]
      : raised;
  });
  /**
   * Ends the visits the ticket leaves, whose runs its chart stops but the one whose agent asks:
   * each keeps what it showed, and calculates no more.
   */
  const endLeft = Effect.fnUntraced(function* (
    work: Work,
    { left, isFinishing }: Pick<typeof LeaveStep.Type, "left" | "isFinishing">,
    turn: TurnContext,
  ) {
    const live = new Set(work.ticket.steps.filter(isLive).map(({ id }) => id));
    work.ticket = endVisits(work.ticket, left, isFinishing, turn.now);
    for (const step of work.ticket.steps) {
      if (!live.has(step.id) || isLive(step)) continue;
      const snapshot = yield* stepContents(work, step);
      const linkedFileIds = (fields: ReadonlyArray<FieldView>): ReadonlyArray<AttachmentId> =>
        fields.flatMap((field) => [
          ...field.records.flatMap((linked) => linked.files.map(({ id }) => id)),
          ...field.rows.flatMap((row) => linkedFileIds(row.fields)),
        ]);
      const fields = [...snapshot.fields, ...snapshot.inputs];
      const attachments = new Set([
        ...snapshot.files.map(({ id }) => id),
        ...buildFieldFileIds(fields).filter(isAttachmentId),
        ...linkedFileIds(fields),
      ]);
      yield* tickets.completedSteps.save(work.ticket.id, step.id, snapshot, [...attachments]);
      yield* scripts.forget(work.ticket.id, definitionOf(work, step));
    }
    yield* save(work);
  });
  /** Completes the step a completing event was sent from, as its chart leaves it. */
  const complete = Effect.fnUntraced(function* (leaving: typeof LeaveStep.Type, turn: TurnContext) {
    const actorId = yield* actorOfTurn(turn);
    const work = yield* loadTicket(turn.execution.id);
    let step = yield* instanceOf(work, leaving.step!);
    yield* requireSees(work, step, actorId);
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
      putStep(work, step);
    }
    const refusal = stepCompletionRefusal(stepsOf(work.version), definition, work.ticket, step);
    if (refusal !== null) return yield* new WorkflowRefused({ reason: refusal });
    yield* endLeft(work, leaving, turn);
    yield* recordLeaving(work, step, actorId, leaving);
    return [];
  });
  const recordLeaving = (
    work: Work,
    step: Step,
    actorId: string,
    { event, reason }: typeof LeaveStep.Type,
  ) =>
    event === DONE
      ? record("workflows.markStepDone", actorId, targetOf(work, step))
      : record("workflows.sendStepEvent", actorId, targetOf(work, step), { event, reason });
  /** Leaves a step that stays as it is, on an event someone sent from it or as time leads on. */
  const leave = Effect.fnUntraced(function* (leaving: typeof LeaveStep.Type, turn: TurnContext) {
    const work = yield* loadTicket(turn.execution.id);
    if (leaving.step !== null) {
      const actorId = yield* actorOfTurn(turn);
      const step = yield* instanceOf(work, leaving.step);
      yield* requireSees(work, step, actorId);
      yield* recordLeaving(work, step, actorId, leaving);
    }
    yield* endLeft(work, leaving, turn);
    return [];
  });
  /** Blocks a step, as its chart stops its runs. */
  const block = Effect.fnUntraced(function* (event: typeof BlockEvent.Type, turn: TurnContext) {
    const actorId = yield* actorOfTurn(turn);
    const work = yield* loadTicket(turn.execution.id);
    const step = yield* instanceOf(work, event.step);
    yield* requireSees(work, step, actorId);
    putStep(work, { ...step, status: { type: "blocked", at: turn.now, reason: event.reason } });
    yield* save(work);
    yield* record("workflows.blockStep", actorId, targetOf(work, step));
    return [];
  });
  const unblock = Effect.fnUntraced(function* (event: typeof StepEvent.Type, turn: TurnContext) {
    const actorId = yield* actorOfTurn(turn);
    const work = yield* loadTicket(turn.execution.id);
    const step = yield* instanceOf(work, event.step);
    yield* requireSees(work, step, actorId);
    putStep(work, { ...step, status: { type: "working", at: turn.now } });
    yield* save(work);
    yield* record("workflows.unblockStep", actorId, targetOf(work, step));
    return [];
  });
  const cancel = Effect.fnUntraced(function* (
    { reason }: typeof CancelEvent.Type,
    turn: TurnContext,
  ) {
    const actorId = yield* actorOfTurn(turn);
    const work = yield* loadTicket(turn.execution.id);
    const active = currentStep(work.ticket);
    if (active !== null) yield* scripts.forget(work.ticket.id, definitionOf(work, active));
    work.ticket = {
      ...work.ticket,
      status: reason === null ? { type: "cancelled" } : { type: "cancelled", reason },
    };
    yield* save(work);
    // Recorded on the step the ticket stopped in, whose history then ends with it.
    yield* record(
      "workflows.cancelTicket",
      actorId,
      targetOf(work, occupiedStep(work.ticket) ?? undefined),
    );
    return [];
  });
  /**
   * Someone asks for a run on a step: it starts for them with the step's assignee, each of whom
   * may use its agent there, through the host's own START_RUN.
   */
  const startRun = Effect.fnUntraced(function* (run: typeof RunEvent.Type, turn: TurnContext) {
    const work = yield* loadTicket(turn.execution.id);
    const step = yield* instanceOf(work, run.step);
    const actorId = yield* actorOfTurn(turn);
    yield* requireSees(work, step, actorId);
    const automationId = AutomationId.make(run.automation);
    const sender = yield* runSenderOf(work, turn.sender ?? [], step.assignee);
    yield* requireRunners(automationId, sender, work, step);
    yield* record("workflows.runStepAutomation", actorId, targetOf(work, step), { automationId });
    const started: typeof StartRunEvent.Type = { ...run, isAutomatic: false, startedBy: actorId };
    return [{ type: START_RUN, payload: started, sender }];
  });
  /** Someone stops an automation's runs on a step, saying so as a run that ends by itself does. */
  const stopRun = Effect.fnUntraced(function* (event: typeof StopRunEvent.Type, turn: TurnContext) {
    const actorId = yield* actorOfTurn(turn);
    const work = yield* loadTicket(turn.execution.id);
    const step = yield* instanceOf(work, event.step);
    yield* requireSees(work, step, actorId);
    const automationId = AutomationId.make(event.automation);
    const stopping = [false, true].flatMap((isMention) => {
      const slot = runSlotOf(stepsOf(work.version), event.step, automationId, isMention);
      return slot !== null && turn.children[slot] !== undefined ? [slot] : [];
    });
    yield* Effect.forEach(
      stopping,
      () =>
        notify({
          kind: "automation_ended",
          to: step.assignee,
          project: work.project,
          step,
          actorId,
        }),
      { discard: true },
    );
    yield* record("workflows.stopStepAutomation", actorId, targetOf(work, step), { automationId });
    return [];
  });
  /**
   * A run on a step ended by itself: the step keeps why its phase was skipped, and its assignee
   * hears.
   */
  const runEnded = Effect.fnUntraced(function* (params: Schema.Json, turn: TurnContext) {
    const ended = decodeRunEnded(params);
    const work = yield* loadTicket(turn.execution.id);
    const step = yield* instanceOf(work, ended.step);
    // A run that couldn't start on the step at all was unavailable there.
    const reason =
      ended.event.output?.skipped ??
      (ended.event.error?.reason === "not_permitted" ? "automation_unavailable" : null);
    if (reason !== null && isSkipReason(reason)) {
      putStep(work, {
        ...step,
        skippedAutomations: [
          ...(step.skippedAutomations ?? []),
          { automationId: ended.automation, reason, at: turn.now },
        ],
      });
      yield* save(work);
    }
    yield* notify({
      kind: "automation_ended",
      to: step.assignee,
      project: work.project,
      step,
      actorId: null,
    });
    return [];
  });
  /**
   * Starts the automations that wait for the step's entry automations, as its chart says the last
   * of those ended: for whomever the last run acted for, or whoever stopped it.
   */
  const startFollowUps = Effect.fnUntraced(function* (
    { step: definitionId, slot }: typeof FollowUps.Type,
    turn: TurnContext,
  ) {
    const work = yield* loadTicket(turn.execution.id);
    const step = yield* instanceOf(work, definitionId);
    const endedRun =
      slot === null ? undefined : (yield* runtime.lastChildren(work.ticket.id))[slot];
    const cause =
      endedRun === undefined
        ? (turn.sender ?? [])
        : ((yield* runtime.read(endedRun.id))?.grant.chain ?? []);
    const raised = yield* automaticRuns(work, step, "entry_automations_finished", cause, turn.now);
    yield* save(work);
    return raised;
  });
  type UpdateRefusal = WorkflowRefused | NotFound | AccessDenied;
  /** What each data command and review does to its ticket, in the turn that takes it. */
  const commands: {
    readonly [C in TicketCommand]: (
      actorId: string,
      input: Payload<C>,
      turn: TurnContext,
    ) => Effect.Effect<ReadonlyArray<RaisedEvent> | void, UpdateRefusal>;
  } = {
    setStepField,
    setRecordAssociation,
    removeAssociatedRecord,
    proposeStepField,
    approveProposal,
    discardProposal,
    reviewProposals,
    setProposalFilters,
    setCalculatedStepRow,
    setCalculatedItem,
    excludeCalculatedItem,
    setCandidateRemoved,
    setCandidateNote,
    approveCalculatedStep,
    confirmRecordEntry,
    attachStepFile,
    setStepAssignee,
  };
  /** Runs a command's own checks and change in the turn that takes it, as its sender. */
  const perform = Effect.fnUntraced(function* (
    command: TicketCommand,
    input: Schema.Json,
    turn: TurnContext,
  ): Effect.fn.Return<ReadonlyArray<RaisedEvent>, UpdateRefusal> {
    const run = commands[command] as (
      actorId: string,
      input: unknown,
      turn: TurnContext,
    ) => Effect.Effect<ReadonlyArray<RaisedEvent> | void, UpdateRefusal>;
    const decoded = commandCodecs.get(command)!.decode(input);
    const raised = (yield* run(yield* actorOfTurn(turn), decoded, turn)) ?? [];
    // The change may be one a condition of the chart reads, or the top step calculates from.
    const work = yield* loadTicket(turn.execution.id);
    return [
      ...(yield* readFieldsOf(work)),
      ...raised,
      ...(yield* scripts.refresh(work.ticket, work.version)),
    ];
  });
  const update = ({ command, input }: typeof UpdateEvent.Type, turn: TurnContext) =>
    isUpdateCommand(command)
      ? perform(command, input, turn)
      : Effect.die(new Error(`No ticket command ${command}.`));
  type CommandInput = { readonly stepId: string; readonly commandId: string };
  /** A change to a ticket's data, made in a turn of its execution. */
  const updateCommand =
    <C extends UpdateCommand>(command: C) =>
    (actorId: string, input: Payload<C> & CommandInput) =>
      sendStepCommand(
        actorId,
        input.stepId,
        { type: "UPDATE", payload: { command, input: commandCodecs.get(command)!.encode(input) } },
        input.commandId,
      );
  /** A review of a step, which only its working step takes. */
  const reviewCommand =
    <E extends ReviewEventName>(event: E) =>
    (actorId: string, input: Payload<(typeof REVIEWS)[E]> & CommandInput) =>
      Effect.gen(function* () {
        const { step } = yield* loadStep(input.stepId);
        yield* sendStepCommand(
          actorId,
          input.stepId,
          {
            type: event,
            payload: {
              step: step.stepDefinitionId,
              input: commandCodecs.get(REVIEWS[event])!.encode(input),
            },
          },
          input.commandId,
        );
      });
  const effects: {
    readonly [E in (typeof WORKFLOW_EFFECTS)[number]]: (
      params: Schema.Json,
      turn: TurnContext,
    ) => Effect.Effect<ReadonlyArray<RaisedEvent>, UpdateRefusal>;
  } = {
    open: (_, turn) => open(turn),
    enter: (params, turn) => enter(decodeEnter(params), turn),
    complete: (params, turn) => complete(decodeLeave(params), turn),
    leave: (params, turn) => leave(decodeLeave(params), turn),
    block: (params, turn) => block(decodeBlock(params), turn),
    unblock: (params, turn) => unblock(decodeStepEvent(params), turn),
    cancel: (params, turn) => cancel(decodeCancel(params), turn),
    update: (params, turn) => update(decodeUpdate(params), turn),
    proposeStepField: (params, turn) => perform("proposeStepField", params, turn),
    approveProposal: (params, turn) => perform("approveProposal", params, turn),
    discardProposal: (params, turn) => perform("discardProposal", params, turn),
    reviewProposals: (params, turn) => perform("reviewProposals", params, turn),
    confirmRecordEntry: (params, turn) => perform("confirmRecordEntry", params, turn),
    approveCalculatedStep: (params, turn) => perform("approveCalculatedStep", params, turn),
    startRun: (params, turn) => startRun(decodeRun(params), turn),
    stopRun: (params, turn) => stopRun(decodeStopRun(params), turn),
    runEnded,
    startFollowUps: (params, turn) => startFollowUps(decodeFollowUps(params), turn),
    // A done ticket closes once its last run ended.
    close: (_, turn) =>
      Effect.succeed(
        Object.keys(turn.children).length === 0 ? [{ type: CLOSED, payload: null }] : [],
      ),
    refresh: (_, turn) =>
      loadTicket(turn.execution.id).pipe(
        Effect.flatMap((work) => scripts.refresh(work.ticket, work.version)),
      ),
    calculated: (params, turn) => {
      const { step, revision, output } = decodeCalculated(params);
      return scripts
        .apply(turn.execution.id, step, revision, output)
        .pipe(Effect.andThen(loadTicket(turn.execution.id)), Effect.flatMap(readFieldsOf));
    },
  };
  const refused = (refusal: UpdateRefusal) => Effect.fail(new EffectRefused({ reason: refusal }));
  yield* runtime.registerHost("workflow", {
    host: { effects: WORKFLOW_EFFECTS },
    // Its events and input carry what people enter, which its history doesn't keep.
    recordsPayloads: false,
    perform: (name, params, turn) =>
      Effect.suspend(() => effects[name as (typeof WORKFLOW_EFFECTS)[number]](params, turn)).pipe(
        Effect.catchTags({ WorkflowRefused: refused, NotFound: refused, AccessDenied: refused }),
      ),
    // A run's input is written from its step as it is now; a calculation's the chart computed.
    inputOf: ({ slot, input }, turn) =>
      Effect.gen(function* () {
        if (!isRunSlot(slot)) return Result.succeed(input);
        const run = decodeStartRun(input);
        const work = yield* loadTicket(turn.execution.id);
        const step = yield* instanceOf(work, run.step);
        const automationId = AutomationId.make(run.automation);
        return Result.succeed(
          encodeRunInput({
            title: runTitle(work, step),
            trigger: {
              type: "step",
              ticketId: work.ticket.id,
              stepId: step.id,
              automationId,
              startedByActorId: run.startedBy,
              isAutomatic: run.isAutomatic,
            },
            text: null,
            request: run.request,
          }),
        );
      }).pipe(Effect.orDie),
    // A run works on its step and the steps in it alone: its grant holds it there, and what it
    // starts with it.
    scopeOf: ({ slot, input }, turn) =>
      Effect.gen(function* () {
        if (!isRunSlot(slot)) return {};
        const work = yield* loadTicket(turn.execution.id);
        const step = yield* instanceOf(work, decodeStartRun(input).step);
        return { stepId: step.id };
      }).pipe(Effect.orDie),
  });
  /** Those who manage a ticket's project see and control its execution. */
  const managesTicket = (execution: Execution, actor: ReadonlyArray<Principal>) =>
    Effect.gen(function* () {
      const [principal] = actor;
      if (actor.length !== 1 || principal?.kind !== "user") return false;
      const project = yield* projects.get(execution.grant.scope.projectId ?? "");
      return project !== null && canManageProject(yield* actorOf(principal.id), project);
    });
  yield* runtime.registerAccess("workflow", {
    maySee: managesTicket,
    // Sending is not acting: each command checks its sender's access to its step.
    maySend: (_execution, _event, [first, ...rest]) =>
      first === undefined
        ? Effect.succeed(false)
        : authority.isStanding({ chain: [first, ...rest], scope: {} }),
    mayControl: managesTicket,
  });
  yield* automationRuns.registerStepRuns({ phaseMessage });

  return {
    listReachedSteps,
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
      const step = latestVisit(work.ticket, input.stepDefinitionId);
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
    setCalculatedStepRow: updateCommand("setCalculatedStepRow"),
    setCalculatedItem: updateCommand("setCalculatedItem"),
    excludeCalculatedItem: updateCommand("excludeCalculatedItem"),
    setCandidateRemoved: updateCommand("setCandidateRemoved"),
    setCandidateNote: updateCommand("setCandidateNote"),
    approveCalculatedStep: reviewCommand("APPROVE_CALCULATION"),
    setRecordAssociation: updateCommand("setRecordAssociation"),
    removeAssociatedRecord: updateCommand("removeAssociatedRecord"),
    setStepField: updateCommand("setStepField"),
    proposeStepField: reviewCommand("PROPOSE_FIELD"),
    approveProposal: reviewCommand("APPROVE_PROPOSAL"),
    confirmRecordEntry: reviewCommand("CONFIRM_RECORD"),
    discardProposal: reviewCommand("DISCARD_PROPOSAL"),
    reviewProposals: reviewCommand("REVIEW_PROPOSALS"),
    setProposalFilters: updateCommand("setProposalFilters"),
    markStepDone,
    sendStepEvent,
    setStepAssignee: updateCommand("setStepAssignee"),
    blockStep,
    unblockStep,
    commentOnStep,
    attachStepFile: updateCommand("attachStepFile"),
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
