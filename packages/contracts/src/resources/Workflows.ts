import { Session } from "@opencode/schema/session";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AutomationId } from "../models/Automation.ts";
import { ChatId, Report } from "../models/Chat.ts";
import { PhaseNumber, RunStatus } from "../models/ChatOrigin.ts";
import { Attachment, AttachmentId } from "../models/Attachment.ts";
import { NonNegativeInt, StringId, TrimmedNonEmptyString } from "../models/primitives.ts";
import { Collection } from "../models/Collection.ts";
import { CalculatorItems, CalculatorLabels, ItemExclusion } from "../models/StepCalculator.ts";
import { CalculationEdits, CalculationReview } from "../models/CalculationReview.ts";
import { StepResultVersion } from "../models/StepResultHistory.ts";
import {
  ComparisonFields,
  Field,
  FieldTranslations,
  FieldDecimals,
  FieldPathSegment,
  FieldTones,
  FieldValues,
  Layout,
  RecordEntryReview,
  RecordTableColumns,
} from "../models/Field.ts";
import { CollectionRecordView } from "./Collections.ts";

import {
  Comment,
  Proposal,
  ProposalFilter,
  ProvidedInput,
  Refused as WorkflowRefused,
  Slug,
  Step,
  StepDefinition,
  Ticket,
  Project,
  Workflow,
  WorkflowEdit,
  WorkflowVersion,
} from "../models/Workflow.ts";
import { Refused as ChatRefused } from "../models/Chat.ts";
import { AccessDenied } from "../auth/Authorization.ts";
import { NotFound } from "./errors.ts";

export const WorkflowErrors = Schema.Union([WorkflowRefused, NotFound, AccessDenied]);

/** What a field is set to: text (including URLs), a number, yes/no, row ids, or nothing. */
export const FieldValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Array(Schema.String),
  Schema.Null,
]);
export type FieldValue = typeof FieldValue.Type;

const ProjectWithWorkflow = { project: Project, workflow: Workflow };

const project = { projectId: StringId };

/** One member of one of the workflow's steps in a project; `stepId` is the step's definition id. */
const stepMember = { ...project, stepId: StringId, userId: StringId };

/**
 * A project as those who manage it set it up. They see its structure and people, and of its
 * tickets only what identifies them: no description, no step content.
 */
export const ProjectView = Schema.Struct({
  ...ProjectWithWorkflow,
  /** The version new tickets start on; null before the first adoption. */
  adopted: Schema.NullOr(WorkflowVersion),
  /** The workflow's newest version, which the project can adopt. */
  latest: WorkflowVersion,
  /** Who works on each of the workflow's steps; sub-steps have their step's members. */
  members: Schema.Array(Schema.Struct(Struct.pick(stepMember, ["stepId", "userId"]))),
  /** Each with the version it runs on, which may be older than the adopted one. */
  openTickets: Schema.Array(
    Schema.Struct(Struct.pick(Ticket.fields, ["id", "title", "status", "workflowVersionId"])),
  ),
  /** Whether the viewer is one of the project's listed admins, who alone cancel its tickets. */
  canCancelTickets: Schema.Boolean,
});
export type ProjectView = typeof ProjectView.Type;

const idOrSlug = { idOrSlug: TrimmedNonEmptyString };

const CalculatorOption = Schema.Struct({
  id: AutomationId,
  title: TrimmedNonEmptyString,
  inputs: Schema.Array(TrimmedNonEmptyString),
  outputs: Schema.Array(TrimmedNonEmptyString),
  hasExport: Schema.optionalKey(Schema.Literal(true)),
  review: Schema.optionalKey(Schema.Literal(true)),
});
export type CalculatorOption = typeof CalculatorOption.Type;

/** A workflow with its newest version: the draft a save changes, or the frozen one it follows. */
export const WorkflowView = Schema.Struct({
  workflow: Workflow,
  version: WorkflowVersion,
  canEdit: Schema.Boolean,
  canSetEditors: Schema.Boolean,
  calculators: Schema.Array(CalculatorOption),
});
export type WorkflowView = typeof WorkflowView.Type;

const VersionNameView = Schema.Struct(Struct.pick(WorkflowVersion.fields, ["id", "number"]));

/** A version as the caller read it, so that a save or an adoption of an older draft is refused. */
const versionRead = { versionId: StringId, revision: WorkflowVersion.fields.revision };

/** A step without its values. */
export const StepSummaryView = Schema.Struct(
  Struct.pick(Step.fields, ["id", "stepDefinitionId", "parentStepId", "status", "assignee"]),
);
export type StepSummaryView = typeof StepSummaryView.Type;

/** A ticket with the step it is in, and none of its values. */
export const TicketSummaryView = Schema.Struct({
  ...Struct.pick(Ticket.fields, ["id", "projectId", "title", "status"]),
  currentStep: Schema.NullOr(StepSummaryView),
});
export type TicketSummaryView = typeof TicketSummaryView.Type;

/** A step another step's view names; it opens as a step of its own. */
export const StepNameView = Schema.Struct({ id: StringId, name: TrimmedNonEmptyString });
export type StepNameView = typeof StepNameView.Type;

/**
 * The open tickets of one version of a project's workflow, under that version's steps: only the
 * steps the viewer is a member of, and the tickets in them.
 */
export const ProjectBoardView = Schema.Struct({
  project: Schema.Struct(Struct.pick(Project.fields, ["id", "name", "slug", "isArchived"])),
  version: VersionNameView,
  /** The viewer's steps of the version, each named by its definition's id. */
  columns: Schema.Array(StepNameView),
  /** The adopted version, and the others while they have open tickets the viewer sees. */
  versions: Schema.Array(VersionNameView),
  tickets: Schema.Array(TicketSummaryView),
  canStartTicket: Schema.Boolean,
});
export type ProjectBoardView = typeof ProjectBoardView.Type;

const ticket = { ticketId: StringId };
const step = { stepId: StringId };
/**
 * Every command on a ticket names itself, so that a repeated request acts once and answers what
 * the first did.
 */
const command = { commandId: Schema.String };
const stepDefinition = { ...ticket, stepDefinitionId: StringId };
const recordAssociation = {
  ...step,
  fieldKey: TrimmedNonEmptyString,
  recordKey: TrimmedNonEmptyString,
};

/** The file a field holds. */
const FieldFileView = Schema.Struct(Struct.pick(Attachment.fields, ["id", "name"]));

/** A step's file: who added it and when. */
const StepFileView = Schema.Struct(
  Struct.pick(Attachment.fields, ["id", "name", "uploader", "createdAt"]),
);

/** A field view as it is sent, where its records' times are ISO strings. */
interface FieldViewEncoded extends Omit<FieldView, "records" | "rows"> {
  readonly records: ReadonlyArray<typeof CollectionRecordView.Encoded>;
  readonly rows: ReadonlyArray<{
    readonly id: string | null;
    readonly fields: ReadonlyArray<FieldViewEncoded>;
  }>;
}

/**
 * A field as a step shows it. `key` is the field's path, which sets its value: a field inside a
 * group is `group.field`, and inside a repeatable group's row `group.rowId.field`.
 */
export class FieldView extends Schema.Opaque<FieldView>()(
  Schema.Struct({
    key: TrimmedNonEmptyString,
    label: TrimmedNonEmptyString,
    description: Schema.String,
    translations: Schema.optionalKey(FieldTranslations),
    type: Schema.Union(Field.members.map((member) => member.fields.type)),
    /** A select field's choices, else empty. */
    options: Schema.Array(Schema.String),
    value: Schema.Json,
    isReadOnly: Schema.optionalKey(Schema.Boolean),
    /** A number field's decimal places to show, when it sets them. */
    decimals: Schema.optionalKey(FieldDecimals),
    /** A number field's decimal places below 1, when it sets them. */
    decimalsBelowOne: Schema.optionalKey(FieldDecimals),
    /** A number field's unit, when it has one. */
    unit: Schema.optionalKey(TrimmedNonEmptyString),
    /** A select field's tones by option, when it sets them. */
    tones: Schema.optionalKey(FieldTones),
    /** Whether a select field holds a list of its options. */
    isMultiple: Schema.optionalKey(Schema.Boolean),
    /** How a repeatable group's entries are shown, when it sets that. */
    layout: Schema.optionalKey(Layout),
    /** Whether the text is shown as Markdown; its value stays the original source. */
    isMarkdown: Schema.optionalKey(Schema.Boolean),
    /** Whether the text is a collection's secret, shown only by its last characters. */
    isSecret: Schema.optionalKey(Schema.Boolean),
    /** Whether agents only propose its value, for a member to approve. */
    isReviewed: Schema.optionalKey(Schema.Boolean),
    comparisonFields: Schema.optionalKey(ComparisonFields),
    recordTableColumns: Schema.optionalKey(RecordTableColumns),
    /** A sibling URL displayed on this field; its value is still kept in that URL field. */
    linkUrl: Schema.optionalKey(Schema.String),
    /** A link field's collection, whose record its value keys. */
    linkedCollectionId: Schema.optionalKey(StringId),
    repeatable: Schema.Boolean,
    file: Schema.NullOr(FieldFileView),
    /**
     * A repeatable group's row fields as its definition declares them, rows or not: a row's field
     * key is `group.rowId.id`. Empty for other fields.
     */
    rowFields: Schema.Array(Field),
    /** A records field's collection; null for other fields, or when the collection is gone. */
    collection: Schema.NullOr(
      Schema.Struct(
        Struct.pick(Collection.fields, [
          "id",
          "title",
          "fields",
          "primaryKeyFieldId",
          "columnOrder",
          "layout",
        ]),
      ),
    ),
    /** A records field's records, in the order it links them. Empty for other fields. */
    records: Schema.Array(CollectionRecordView),
    /** A group's rows: one with a null id for a group that doesn't repeat. Empty for other fields. */
    rows: Schema.Array(
      Schema.Struct({
        id: Schema.NullOr(FieldPathSegment),
        fields: Schema.Array(
          Schema.suspend((): Schema.Codec<FieldView, FieldViewEncoded> => FieldView),
        ),
      }),
    ),
  }),
) {}

const StepFieldSelection = Schema.Struct({
  key: FieldPathSegment,
  /** For an input, disambiguates the same field key from multiple source steps. */
  sourceStepId: Schema.optionalKey(StringId),
  /** For a records field, return only these linked records. */
  recordKeys: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  /** Collection field keys to include in each record's values. An empty list returns keys only. */
  recordFields: Schema.optionalKey(Schema.Array(FieldPathSegment)),
  /** Include proposal IDs, scores, rationale and assessments for this reviewed field. */
  includeProposalDetails: Schema.optionalKey(Schema.Boolean),
});
export type StepFieldSelection = typeof StepFieldSelection.Type;

const StepFieldProposal = Schema.Struct({
  ...Struct.pick(Proposal.fields, ["fieldKey", "value", "isDiscarded"]),
  id: Schema.optionalKey(Proposal.fields.id),
  whyYes: Schema.optionalKey(Proposal.fields.whyYes),
  whyNo: Schema.optionalKey(Proposal.fields.whyNo),
  score: Proposal.fields.score,
  comparison: Proposal.fields.comparison,
  sourceRecordKeys: Proposal.fields.sourceRecordKeys,
});

const ProposalFilterInput = Schema.Struct(
  Struct.pick(ProposalFilter.fields, ["question", "driftSummary", "items"]),
);

const ComparisonSources = Schema.Struct({
  recordsIndex: NonNegativeInt,
  records: Schema.Array(
    Schema.Struct({
      recordKey: TrimmedNonEmptyString,
      criteria: Schema.Array(
        Schema.Struct({ id: FieldPathSegment, name: Schema.String, value: Schema.String }),
      ),
    }),
  ),
});

/**
 * The candidates an earlier step passed on, unreviewed, in one input of the calculation: each with
 * what its proposer said, the source records people removed it from and what they noted on it.
 */
const CandidateInput = Schema.Struct({
  /** The input that holds the candidates, by its field's key and the step of that field. */
  fieldKey: FieldPathSegment,
  sourceStepId: StringId,
  candidates: Schema.Array(
    Schema.Struct({
      recordKey: TrimmedNonEmptyString,
      sourceRecordKeys: Schema.Array(TrimmedNonEmptyString),
      removedFrom: Schema.Array(TrimmedNonEmptyString),
      /** People's note on the candidate, by the source record it is compared with. */
      notes: Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString),
      proposal: Schema.optionalKey(
        Schema.Struct(Struct.pick(Proposal.fields, ["score", "whyYes", "whyNo", "comparison"])),
      ),
    }),
  ),
  comparisonSources: Schema.optionalKey(ComparisonSources),
});

const StepFieldData = Schema.Struct({
  key: FieldPathSegment,
  label: TrimmedNonEmptyString,
  type: FieldView.fields.type,
  value: Schema.Json,
  comparisonSources: Schema.optionalKey(ComparisonSources),
});

const RecordReviewEntries = Schema.Array(
  Schema.Struct({
    recordKey: TrimmedNonEmptyString,
    rowId: Schema.NullOr(FieldPathSegment),
    hasDuplicateEntries: Schema.Boolean,
    isConfirmed: Schema.Boolean,
  }),
);

/**
 * One step as someone who may see it does, with the names of the steps it sits in and of its
 * sub-steps. Of the ticket's other steps it holds nothing, not even their names, but the fields
 * this step declares as inputs.
 */
export const StepView = Schema.Struct({
  ticket: Schema.Struct(Struct.omit(Ticket.fields, ["steps"])),
  projectName: TrimmedNonEmptyString,
  /**
   * The workflow's steps the ticket entered, for whoever sees a closed ticket whole; else just
   * the one this step is or sits in.
   */
  otherSteps: Schema.Array(
    Schema.Struct({ step: StepSummaryView, name: Schema.String, fields: Schema.Array(FieldView) }),
  ),
  /** The steps the viewer can open from this page, in workflow order. */
  stepNavigation: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...StepNameView.fields,
        status: Schema.Literals(["working", "blocked", "completed"]),
        /** Whether one of its automations is running on it now. */
        isAutomationRunning: Schema.Boolean,
      }),
    ),
  ),
  /** How the read-only view of a completed step was obtained. */
  completedStep: Schema.optionalKey(Schema.Literals(["snapshot", "legacy"])),
  /** The fields of earlier steps this step reads. */
  inputs: Schema.Array(FieldView),
  fileExport: Schema.optionalKey(
    Schema.Struct({ label: Schema.optionalKey(TrimmedNonEmptyString) }),
  ),
  calculatedReview: Schema.optionalKey(
    Schema.Struct({
      outputFields: Schema.Array(FieldPathSegment),
      labels: CalculatorLabels,
      /** The records people complete one by one: the records are the input `fieldId`'s. */
      items: Schema.optionalKey(
        Schema.Struct({
          ...CalculatorItems.fields,
          fieldId: FieldPathSegment,
          /** The definitions of the fields people fill in, as the records' collection has them. */
          definitions: Schema.Array(Field),
          edits: Schema.Record(TrimmedNonEmptyString, FieldValues),
          excludedItems: Schema.Record(TrimmedNonEmptyString, ItemExclusion),
          candidateInputs: Schema.Array(CandidateInput),
        }),
      ),
      result: Schema.NullOr(
        Schema.Struct({
          ...CalculationReview.fields,
          revision: TrimmedNonEmptyString,
          isPending: Schema.Boolean,
          isApproved: Schema.Boolean,
        }),
      ),
    }),
  ),
  associationFields: Schema.optionalKey(
    Schema.Record(
      TrimmedNonEmptyString,
      Schema.Array(Schema.Struct({ key: TrimmedNonEmptyString, label: Schema.String })),
    ),
  ),
  /** Review information only when both fields are inputs from the same step. */
  comparisonSources: Schema.optionalKey(Schema.Record(Schema.String, ComparisonSources)),
  inputRecordReviews: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        recordsIndex: NonNegativeInt,
        groupIndex: NonNegativeInt,
        recordKeyFieldId: FieldPathSegment,
        entries: RecordReviewEntries,
      }),
    ),
  ),
  /** The active members of the step, who can be assigned to it. */
  assignableUserIds: Schema.Array(StringId),
  /** The commands run on this step, oldest first; a ticket's first step starts with its creation. */
  history: Schema.Array(
    Schema.Struct({
      command: Schema.String,
      /** Who ran it. */
      actorId: Schema.NullOr(StringId),
      fieldKey: Schema.NullOr(TrimmedNonEmptyString),
      /** Whether entering the step ran it. */
      isAutomatic: Schema.Boolean,
      automation: Schema.NullOr(Schema.Struct({ id: AutomationId, title: TrimmedNonEmptyString })),
      createdAt: Schema.DateTimeUtcFromString,
    }),
  ),
  canCancelTicket: Schema.Boolean,
  step: Step,
  definition: Schema.Struct(
    Struct.pick(StepDefinition.fields, ["name", "instructions", "providedInputs"]),
  ),
  /** The steps a sub-step sits in, outermost first; empty for a step. */
  parents: Schema.Array(StepNameView),
  fields: Schema.Array(FieldView),
  recordReviews: Schema.Array(
    Schema.Struct({
      groupFieldId: FieldPathSegment,
      ...RecordEntryReview.fields,
      entries: RecordReviewEntries,
    }),
  ),
  subSteps: Schema.Array(Schema.Struct({ ...StepSummaryView.fields, name: TrimmedNonEmptyString })),
  comments: Schema.Array(Comment),
  /**
   * The values proposed for its reviewed fields, open or discarded; a records field's with the
   * record it would link, null when it is gone.
   */
  proposals: Schema.Array(
    Schema.Struct({ ...Proposal.fields, record: Schema.NullOr(CollectionRecordView) }),
  ),
  files: Schema.Array(StepFileView),
  /** The automations the step's definition attaches, each with its latest run on this step. */
  automations: Schema.Array(
    Schema.Struct({
      id: AutomationId,
      /** Its runs on this step, newest first: who started each, when, and how it stands. */
      runs: Schema.Array(
        Schema.Struct({
          /** The chat it runs in. */
          chatId: ChatId,
          ranBy: StringId,
          /** Whether entering the step started it, rather than a member. */
          isAutomatic: Schema.Boolean,
          /** Which of the automation's phases it ran, from 1. */
          phase: PhaseNumber,
          startedAt: Schema.DateTimeUtcFromString,
          /** Null while it runs. */
          endedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
          status: RunStatus,
          latestReport: Schema.NullOr(Report),
          /** The Markdown recap it wrote of what it did and found, if it wrote one. */
          report: Schema.NullOr(
            Schema.Struct(Struct.pick(Report.fields, ["message", "translations"])),
          ),
          /** What it used so far. */
          ...Struct.pick(Session.Info.fields, ["cost", "tokens"]),
        }),
      ),
      runLabel: Schema.NullOr(Schema.Literals(["Run", "Run again"])),
      canStop: Schema.Boolean,
      /** Whether a comment that mentions it, as `@` and its title, starts it now. */
      isMentionable: Schema.Boolean,
    }),
  ),
});
export type StepView = typeof StepView.Type;

/** The content presented at completion, including the values and layouts of linked collections. */
export const StepSnapshot = Schema.Struct({
  ...Struct.pick(StepView.fields, [
    "definition",
    "fields",
    "inputs",
    "inputRecordReviews",
    "comparisonSources",
    "recordReviews",
    "subSteps",
    "files",
  ]),
  assignee: Step.fields.assignee,
});
export type StepSnapshot = typeof StepSnapshot.Type;

export const Workflows = RpcGroup.make(
  Rpc.make("listWorkflows", {
    success: Schema.Array(Schema.Struct({ workflow: Workflow, version: WorkflowVersion })),
    error: WorkflowErrors,
  }),
  Rpc.make("getWorkflow", {
    payload: { workflowId: StringId },
    success: WorkflowView,
    error: WorkflowErrors,
  }),
  /** The projects the caller manages. */
  Rpc.make("listProjects", {
    success: Schema.Array(Schema.Struct(ProjectWithWorkflow)),
    error: WorkflowErrors,
  }),
  /** The projects whose board the caller opens: those with a step they are a member of. */
  Rpc.make("listBoards", {
    success: Schema.Array(Schema.Struct(Struct.pick(Project.fields, ["id", "name", "slug"]))),
    error: WorkflowErrors,
  }),
  /** The projects whose first step the caller is a member of, with what starting a ticket asks. */
  Rpc.make("listStartableProjects", {
    success: Schema.Array(
      Schema.Struct({
        ...Struct.pick(Project.fields, ["id", "name"]),
        workflowName: TrimmedNonEmptyString,
        ...Struct.pick(StepDefinition.fields, ["titlePlaceholder"]),
        providedInputs: Schema.Array(ProvidedInput),
        /** The workflow's steps the caller is a member of, as the board shows them. */
        steps: Schema.Array(
          Schema.Struct({
            /** Its place among all the workflow's steps, from 1. */
            number: NonNegativeInt,
            ...Struct.pick(StepDefinition.fields, ["name", "summary"]),
          }),
        ),
        /** Whether an automation starts on the first step as soon as a ticket starts. */
        startsOnEntry: Schema.Boolean,
      }),
    ),
    error: WorkflowErrors,
  }),
  Rpc.make("getProject", {
    payload: idOrSlug,
    success: ProjectView,
    error: WorkflowErrors,
  }),
  Rpc.make("getProjectBoard", {
    /** Omitted, the board of the project's adopted version. */
    payload: { ...idOrSlug, versionId: Schema.optionalKey(StringId) },
    success: ProjectBoardView,
    error: WorkflowErrors,
  }),
  /** The workflow starts as a draft of its first version, with the caller as its creator. */
  Rpc.make("createWorkflow", {
    payload: {
      name: TrimmedNonEmptyString,
      /** Applied to the empty draft; omitted, the workflow starts with no steps. */
      edits: Schema.optionalKey(Schema.Array(WorkflowEdit)),
    },
    success: Schema.Struct({ workflowId: StringId }),
    error: WorkflowErrors,
  }),
  /** Renames the workflow in place; no version changes. */
  Rpc.make("renameWorkflow", {
    payload: { workflowId: StringId, name: Workflow.fields.name },
    error: WorkflowErrors,
  }),
  Rpc.make("setWorkflowEditors", {
    payload: { workflowId: StringId, editorUserIds: Workflow.fields.editorUserIds },
    error: WorkflowErrors,
  }),
  /** For good: no new project uses the workflow and none adopts a version of it. */
  Rpc.make("archiveWorkflow", { payload: { workflowId: StringId }, error: WorkflowErrors }),
  /**
   * Applies the edits, in order, to the workflow's newest version: a draft is overwritten, and a
   * frozen version gets the next one as a draft. Refused with `stale_draft` unless `versionId` and
   * `revision` are that newest version as the caller read it.
   */
  Rpc.make("saveWorkflowDraft", {
    payload: { ...versionRead, edits: Schema.Array(WorkflowEdit) },
    error: WorkflowErrors,
  }),
  /** The project adopts no version yet: an admin does that once its people are chosen. */
  Rpc.make("createProject", {
    payload: {
      workflowId: StringId,
      /** Omitted, the workflow's name. */
      name: Schema.optionalKey(TrimmedNonEmptyString),
    },
    success: Schema.Struct(project),
    error: WorkflowErrors,
  }),
  /**
   * New tickets of the project start on this version of its workflow, which is frozen from now on;
   * tickets already started stay on theirs until `moveOpenTickets`. Refused with `stale_draft`
   * when the version was saved after `revision`, and with `step_without_members` until each of its
   * steps has an active member.
   */
  Rpc.make("adoptWorkflowVersion", {
    payload: {
      ...project,
      ...versionRead,
    },
    error: WorkflowErrors,
  }),
  /**
   * Moves the project's open tickets on an older version of its workflow to the adopted one, each
   * standing on the steps it stands on. A ticket stays on its version when the adopted one lost a
   * step it entered, puts a step it entered after its own or gives its step sub-steps it never
   * entered, or while an event of its waits for someone to retry or discard it.
   */
  Rpc.make("moveOpenTickets", {
    payload: project,
    success: Schema.Struct({
      moved: Schema.Array(Schema.Struct(Struct.pick(Ticket.fields, ["id", "title"]))),
      stayed: Schema.Array(
        Schema.Struct({
          ...Struct.pick(Ticket.fields, ["id", "title"]),
          reason: Schema.Literals(["step_removed", "step_reentered", "sub_steps_added", "parked"]),
        }),
      ),
    }),
    error: WorkflowErrors,
  }),
  /** Omitted fields are left unchanged. */
  Rpc.make("updateProject", {
    payload: {
      ...project,
      name: Schema.optionalKey(TrimmedNonEmptyString),
      /** Refused with `slug_taken` when another project has it; null clears it. */
      slug: Schema.optionalKey(Schema.NullOr(Slug)),
      defaultAssignees: Schema.optionalKey(Project.fields.defaultAssignees),
      stepHistoryAccess: Project.fields.stepHistoryAccess,
      automationTriggers: Project.fields.automationTriggers,
      /** Refused with `last_admin` when it leaves no active admin. */
      adminUserIds: Schema.optionalKey(Project.fields.adminUserIds),
    },
    error: WorkflowErrors,
  }),
  /**
   * For good: the project starts no new ticket, adopts no version and runs no automation on a
   * step, while its open tickets are worked to their end.
   */
  Rpc.make("archiveProject", { payload: project, error: WorkflowErrors }),
  /** Adding oneself is an entry of the command log like any other. */
  Rpc.make("addStepMember", { payload: stepMember, error: WorkflowErrors }),
  /** Refused with `member_assigned` while they are assigned to the step on an open ticket. */
  Rpc.make("removeStepMember", { payload: stepMember, error: WorkflowErrors }),
  /** The open tickets' steps that keep someone a member: those they are assigned to under the step. */
  Rpc.make("listStepAssignments", {
    payload: stepMember,
    success: Schema.Array(
      Schema.Struct({
        ticketTitle: Ticket.fields.title,
        stepId: StringId,
        stepName: TrimmedNonEmptyString,
      }),
    ),
    error: WorkflowErrors,
  }),
  /**
   * The project and, of its adopted version, the steps the caller is a member of, each without its
   * inputs: those would name the other steps.
   */
  Rpc.make("getProjectWorkflow", {
    payload: project,
    success: Schema.Struct({
      projectId: StringId,
      name: Schema.String,
      steps: WorkflowVersion.fields.steps,
    }),
    error: WorkflowErrors,
  }),
  Rpc.make("listTickets", {
    payload: { ...project, query: Schema.optionalKey(Schema.String) },
    success: Schema.Struct({
      total: Schema.Number,
      tickets: Schema.Array(
        Schema.Struct({
          ...Struct.pick(Ticket.fields, ["id", "title", "status"]),
          steps: Schema.Array(
            Schema.Struct(Struct.pick(Step.fields, ["id", "stepDefinitionId", "status"])),
          ),
        }),
      ),
    }),
    error: WorkflowErrors,
  }),
  /** The ticket with only the steps the caller sees. */
  Rpc.make("getTicket", {
    payload: ticket,
    success: Ticket,
    error: WorkflowErrors,
  }),
  Rpc.make("startTicket", {
    payload: {
      ...project,
      ...command,
      title: TrimmedNonEmptyString,
      description: Schema.optionalKey(Schema.String),
      /** The first step's provided inputs by field key; a file's value is an uploaded file's id. */
      values: Schema.optionalKey(FieldValues),
    },
    success: Schema.Struct(step),
    error: WorkflowErrors,
  }),
  /**
   * Starts a ticket on the built-in support board, which anyone signed in can do: the problem, the
   * page it was on and, from a step's page, the step as the caller saw it.
   */
  Rpc.make("fileSupportRequest", {
    payload: {
      ...command,
      problem: TrimmedNonEmptyString,
      url: TrimmedNonEmptyString,
      stepId: Schema.optionalKey(StringId),
      /** Uploaded files the request carries, such as screenshots. */
      attachmentIds: Schema.optionalKey(Schema.Array(AttachmentId)),
    },
    success: Schema.Struct(step),
    error: WorkflowErrors,
  }),
  Rpc.make("cancelTicket", {
    payload: { ...ticket, ...command, reason: Schema.optionalKey(Schema.String) },
    error: WorkflowErrors,
  }),
  Rpc.make("watchStep", {
    payload: {
      ...step,
      /**
       * Whether its linked records carry only what their tables and cards show; getStepRecord
       * reads one whole.
       */
      shouldSummarizeRecords: Schema.optionalKey(Schema.Boolean),
    },
    success: StepView,
    error: WorkflowErrors,
    stream: true,
  }),
  /** The step once, its linked records whole; an automation reads its own step. */
  Rpc.make("getStep", { payload: step, success: StepView, error: WorkflowErrors }),
  /** One record the step links, whole, as its viewer may see it. */
  Rpc.make("getStepRecord", {
    payload: { ...step, collectionId: StringId, key: TrimmedNonEmptyString },
    success: CollectionRecordView,
    error: WorkflowErrors,
  }),
  Rpc.make("getStepResultHistory", {
    payload: { ...stepDefinition, resultKey: TrimmedNonEmptyString },
    success: Schema.Array(StepResultVersion),
    error: WorkflowErrors,
  }),
  Rpc.make("exportStepResult", {
    payload: step,
    success: FieldFileView,
    error: WorkflowErrors,
  }),
  Rpc.make("setCalculatedStepRow", {
    payload: {
      ...step,
      ...command,
      rowId: FieldPathSegment,
      revision: TrimmedNonEmptyString,
      values: CalculationEdits,
    },
    error: WorkflowErrors,
  }),
  /** Sets what people entered for one field of a record, or with null goes back to the record's. */
  Rpc.make("setCalculatedItem", {
    payload: {
      ...step,
      ...command,
      recordKey: TrimmedNonEmptyString,
      fieldId: FieldPathSegment,
      values: Schema.NullOr(FieldValues),
    },
    error: WorkflowErrors,
  }),
  /** Leaves a record out of the calculation for a reason, or with null takes it back in. */
  Rpc.make("excludeCalculatedItem", {
    payload: {
      ...step,
      ...command,
      recordKey: TrimmedNonEmptyString,
      reason: Schema.NullOr(TrimmedNonEmptyString),
    },
    error: WorkflowErrors,
  }),
  /** Removes a candidate from one source record's comparison, or with `isRemoved` false restores it. */
  Rpc.make("setCandidateRemoved", {
    payload: {
      ...step,
      ...command,
      recordKey: TrimmedNonEmptyString,
      sourceRecordKey: TrimmedNonEmptyString,
      isRemoved: Schema.Boolean,
    },
    error: WorkflowErrors,
  }),
  /** Notes a candidate for one source record's comparison, or with `note` null clears the note. */
  Rpc.make("setCandidateNote", {
    payload: {
      ...step,
      ...command,
      recordKey: TrimmedNonEmptyString,
      sourceRecordKey: TrimmedNonEmptyString,
      note: Schema.NullOr(TrimmedNonEmptyString),
    },
    error: WorkflowErrors,
  }),
  Rpc.make("approveCalculatedStep", {
    payload: { ...step, ...command, revision: TrimmedNonEmptyString },
    error: WorkflowErrors,
  }),
  Rpc.make("setRecordAssociation", {
    payload: {
      ...recordAssociation,
      ...command,
      sourceRecordKeys: Schema.UniqueArray(TrimmedNonEmptyString),
    },
    error: WorkflowErrors,
  }),
  Rpc.make("removeAssociatedRecord", {
    payload: { ...recordAssociation, ...command },
    error: WorkflowErrors,
  }),
  /**
   * The script files of the step's calculation and of its file export, by the agent that holds
   * them. Only a conversation held on the step reads them.
   */
  Rpc.make("getStepScripts", {
    payload: step,
    success: Schema.Struct({
      scripts: Schema.Array(
        Schema.Struct({
          agentId: StringId,
          name: Schema.String,
          uses: Schema.Array(Schema.Literals(["calculation", "export"])),
          files: Schema.Record(Schema.String, Schema.String),
        }),
      ),
    }),
    error: WorkflowErrors,
  }),
  /**
   * Changes a script file of the step's calculation or file export: each edit replaces text that
   * occurs exactly once, in order. Every step and ticket using that script gets the change.
   */
  Rpc.make("editStepScript", {
    payload: {
      ...step,
      agentId: StringId,
      path: TrimmedNonEmptyString,
      edits: Schema.NonEmptyArray(
        Schema.Struct({
          oldText: Schema.String.check(Schema.isMinLength(1)),
          newText: Schema.String,
        }),
      ),
    },
    error: WorkflowErrors,
  }),
  Rpc.make("getStepFields", {
    payload: {
      ...step,
      inputs: Schema.optionalKey(Schema.Array(StepFieldSelection)),
      fields: Schema.optionalKey(Schema.Array(StepFieldSelection)),
    },
    success: Schema.Struct({
      inputs: Schema.Array(Schema.Struct({ ...StepFieldData.fields, sourceStepId: StringId })),
      fields: Schema.Array(StepFieldData),
      proposals: Schema.Array(StepFieldProposal),
    }),
    error: WorkflowErrors,
  }),
  Rpc.make("setStepField", {
    payload: {
      ...step,
      ...command,
      fieldKey: TrimmedNonEmptyString,
      value: FieldValue,
      sourceRecordKeys: Proposal.fields.sourceRecordKeys,
    },
    error: WorkflowErrors,
  }),
  /**
   * Proposes a value for a reviewed field, for a member to approve or discard: a records field's
   * proposal is one record's key. Refused when the value is already proposed, discarded or held.
   */
  Rpc.make("proposeStepField", {
    payload: {
      ...step,
      ...command,
      fieldKey: TrimmedNonEmptyString,
      value: FieldValue,
      ...Struct.pick(Proposal.fields, [
        "whyYes",
        "whyNo",
        "score",
        "comparison",
        "sourceRecordKeys",
      ]),
    },
    error: WorkflowErrors,
  }),
  /** A member sets the field to the proposed value, or links its record. */
  Rpc.make("approveProposal", {
    payload: { ...step, ...command, proposalId: StringId },
    error: WorkflowErrors,
  }),
  /** A member turns the proposal down; nobody can propose its value again. */
  Rpc.make("discardProposal", {
    payload: { ...step, ...command, proposalId: StringId },
    error: WorkflowErrors,
  }),
  /** A member approves and/or turns down multiple open proposals on one field atomically. */
  Rpc.make("reviewProposals", {
    payload: {
      ...step,
      ...command,
      fieldKey: TrimmedNonEmptyString,
      approveIds: Schema.Array(StringId),
      discardIds: Schema.Array(StringId),
    },
    error: WorkflowErrors,
  }),
  /** Replaces the discrepancy-filter questions for a reviewed field's open proposals. */
  Rpc.make("setProposalFilters", {
    payload: {
      ...step,
      ...command,
      fieldKey: TrimmedNonEmptyString,
      filters: Schema.Array(ProposalFilterInput),
    },
    error: WorkflowErrors,
  }),
  /** A member saves and confirms one group entry for a linked record. */
  Rpc.make("confirmRecordEntry", {
    payload: {
      ...step,
      ...command,
      groupFieldId: FieldPathSegment,
      recordKey: TrimmedNonEmptyString,
      rowId: FieldPathSegment,
      previousValues: Schema.NullOr(FieldValues),
      values: FieldValues,
    },
    error: WorkflowErrors,
  }),
  Rpc.make("markStepDone", {
    payload: { ...step, ...command },
    success: Schema.Struct({ nextStepId: Schema.NullOr(StringId) }),
    error: WorkflowErrors,
  }),
  Rpc.make("runStepAutomation", {
    payload: { ...step, ...command, automationId: AutomationId },
    error: Schema.Union([WorkflowErrors, ChatRefused]),
  }),
  Rpc.make("stopStepAutomation", {
    payload: { ...step, ...command, automationId: AutomationId },
    error: WorkflowErrors,
  }),
  /**
   * Sets one ticket's step assignee, a member of the step; null clears it. Those who manage the
   * project do it on any step of an open ticket, without seeing the step.
   */
  Rpc.make("setStepAssignee", {
    payload: { ...step, ...command, assignee: Step.fields.assignee },
    error: WorkflowErrors,
  }),
  Rpc.make("blockStep", {
    payload: { ...step, ...command, reason: Schema.String },
    error: WorkflowErrors,
  }),
  Rpc.make("unblockStep", { payload: { ...step, ...command }, error: WorkflowErrors }),
  /** Posts a comment; one by a person that mentions an automation the project runs on mention starts it. */
  Rpc.make("commentOnStep", {
    payload: {
      ...step,
      ...command,
      body: TrimmedNonEmptyString,
      /** An agent's comment in German and Italian; it writes the body in English. */
      translations: Comment.fields.translations,
    },
    error: Schema.Union([WorkflowErrors, ChatRefused]),
  }),
  Rpc.make("attachStepFile", {
    payload: {
      ...step,
      ...command,
      attachmentId: AttachmentId,
      /** The file field it fills: a step holds files only in its fields and provided inputs. */
      fieldKey: TrimmedNonEmptyString,
    },
    error: WorkflowErrors,
  }),
).prefix("workflows.");
