import * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";

import { type Agent, canUse } from "./Agent.ts";
import type { Capability } from "./Capability.ts";
import { AutomationId } from "./Automation.ts";
import type { Scope } from "./Grant.ts";
import {
  Field,
  FieldPathSegment,
  type ComparisonCriteria,
  Fields,
  FieldValues,
  groupRows,
  hasDistinctIds,
  holdsData,
  isCollectionOnly,
  isUrlFieldValue,
  type Layout,
  type RecordTableColumns,
  recordKeys,
  rowIds,
  valuesProblem,
} from "./Field.ts";
import { NonNegativeInt, StringId, Translations, TrimmedNonEmptyString } from "./primitives.ts";
import {
  CalculatorInput,
  CalculatorLabels,
  StepCalculation,
  StepCalculator,
} from "./StepCalculator.ts";
import { Chart } from "./Chart.ts";
import { StepFlow } from "./StepFlow.ts";
import {
  addStep,
  findWorkflowProblem,
  linearChart,
  moveStep,
  removeStep,
  viewStates,
  viewTree,
  WorkflowEvents,
} from "./WorkflowChart.ts";

/** A field of an earlier step that a step reads: the whole field, a group with all its rows. */
export const StepInput = CalculatorInput;
export type StepInput = typeof StepInput.Type;

/**
 * A value a person gives when starting a ticket, kept in the first step's values under its
 * field's id: changed on that step while it's open, read by later steps that take it as an input.
 */
export const ProvidedInput = Schema.Struct({
  field: Field,
  /** Whether a ticket can start without it. */
  isRequired: Schema.Boolean,
});
export type ProvidedInput = typeof ProvidedInput.Type;

/**
 * What starts an automation attached to a step: a member on demand, or also each ticket entering
 * the step, the step's entry automations all finishing well, or a person's comment on the step
 * that mentions it as `@` and its title.
 */
export const AutomationTrigger = Schema.Literals([
  "on_demand",
  "step_entry",
  "entry_automations_finished",
  "mention",
]);
export type AutomationTrigger = typeof AutomationTrigger.Type;

const viewFields = {
  id: StringId.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u)).annotate({
    description:
      "Identifier unique across all steps and sub-steps in the workflow, of letters, digits, `_` and `-`: it names the step's state in the ticket's program.",
  }),
  name: TrimmedNonEmptyString,
  /** What the step does, in a line for the people starting a ticket; its instructions are for agents. */
  summary: Schema.optionalKey(Schema.String),
  instructions: Schema.String,
  fields: Fields,
  /**
   * What the step reads of earlier steps, each a field of a step under an earlier step of the
   * workflow; none when left out. Nothing else of other steps reaches whoever works on it.
   */
  inputs: Schema.Array(StepInput).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** What people give when they start a ticket; only the first step has any. */
  providedInputs: Schema.Array(ProvidedInput).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /** On the first step, an example of a ticket's title, shown where people type it. */
  titlePlaceholder: Schema.optionalKey(Schema.String),
  /** The automations people run on this step, the same in every project; none when left out. */
  automationIds: Schema.UniqueArray(AutomationId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /** What starts each of its automations; one left out runs on demand. */
  automationTriggers: Schema.optionalKey(Schema.Record(AutomationId, AutomationTrigger)),
  calculator: Schema.optionalKey(StepCalculator),
  /** How work flows through the step, as drawn for people and benchmarks. */
  flow: Schema.optionalKey(StepFlow),
  isDoneWhenApproved: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the step marks itself done, moving the ticket on, once every record review is confirmed and its fields are complete.",
    }),
  ),
};

/**
 * What people see and do while a ticket is in a state of its workflow's chart: the instructions,
 * the fields, the automations at hand. The chart says when it shows and what follows.
 */
export const View = Schema.Struct(viewFields);
export type View = typeof View.Type;

/** A step as a draft sends it, where it may leave out its inputs and automations. */
export interface StepDefinitionEncoded extends Schema.Codec.Encoded<typeof View> {
  readonly subSteps: ReadonlyArray<StepDefinitionEncoded>;
}

/** A view with those its state holds: a step of the workflow, or a sub-step, as the chart nests them. */
export class StepDefinition extends Schema.Class<StepDefinition>("StepDefinition")({
  ...viewFields,
  subSteps: Schema.Array(
    Schema.suspend((): Schema.Codec<StepDefinition, StepDefinitionEncoded> => StepDefinition),
  ).annotate({
    description:
      "Steps that start with their parent and must all be completed before it can finish.",
  }),
}) {}

export const stepNodes = (
  steps: ReadonlyArray<StepDefinition>,
  parentId: string | null = null,
): ReadonlyArray<{ readonly step: StepDefinition; readonly parentId: string | null }> =>
  steps.flatMap((step) => [{ step, parentId }, ...stepNodes(step.subSteps, step.id)]);

export const canReviewEntryField = (field: Field): boolean =>
  field.type === "group"
    ? field.recordReview === undefined && field.fields.every(canReviewEntryField)
    : field.type !== "file" && field.type !== "records" && field.isReviewed !== true;

const hasValidRecordReviews = (fields: ReadonlyArray<Field>) =>
  fields.every((field) => {
    if (field.type !== "group") return true;
    const { recordReview } = field;
    if (recordReview === undefined)
      return field.fields.every((child) => child.type !== "group" || !hasNestedReview(child));
    return (
      field.repeatable &&
      fields.some(
        (other) => other.id === recordReview.recordsFieldId && other.type === "records",
      ) &&
      field.fields.length > 1 &&
      field.fields.some(
        (child) => child.id === recordReview.recordKeyFieldId && child.type === "text",
      ) &&
      field.fields.every(canReviewEntryField)
    );
  });

const hasNestedReview = (field: Extract<Field, { type: "group" }>): boolean =>
  field.recordReview !== undefined ||
  field.fields.some((child) => child.type === "group" && hasNestedReview(child));

export const findStep = (steps: ReadonlyArray<StepDefinition>, id: string) =>
  stepNodes(steps).find((node) => node.step.id === id) ?? null;

/** The fields whose values the step keeps: its provided inputs', then its own. */
export const ownFields = (step: StepDefinition): ReadonlyArray<Field> => [
  ...step.providedInputs.map(({ field }) => field),
  ...step.fields,
];

/** A person types or uploads it before the ticket exists, so it links no records. */
const isProvidable = (field: Field): boolean =>
  field.type === "group"
    ? field.recordReview === undefined && field.fields.every(isProvidable)
    : field.type !== "records" && !isCollectionOnly(field) && field.isReviewed !== true;

/** The position, among the workflow's own steps, of the one that is or holds the step `id`. */
const topLevelIndexOf = (steps: ReadonlyArray<StepDefinition>, id: string) =>
  steps.findIndex((step) => stepNodes([step]).some((node) => node.step.id === id));

/**
 * Every input is a field of a step under an earlier step of the workflow, never a sibling's; only
 * the first step has provided inputs, whose ids its fields don't repeat.
 */
export const hasValidInputs = (steps: ReadonlyArray<StepDefinition>) =>
  stepNodes(steps).every(
    ({ step }) =>
      (step.providedInputs.length === 0 ||
        (step === steps[0] &&
          step.providedInputs.every(({ field }) => isProvidable(field)) &&
          hasDistinctIds(ownFields(step).map(({ id }) => id)))) &&
      step.inputs.every((input) => {
        const source = topLevelIndexOf(steps, input.stepId);
        return (
          source >= 0 &&
          source < topLevelIndexOf(steps, step.id) &&
          ownFields(findStep(steps, input.stepId)!.step).some(({ id }) => id === input.fieldId)
        );
      }) &&
      step.fields.every((field) => {
        const source = field.type === "records" ? field.recordAssociationSource : undefined;
        return (
          source === undefined ||
          (step.inputs.some(isSameInput(source)) &&
            findStep(steps, source.stepId)?.step.fields.some(
              ({ id, type }) => id === source.fieldId && type === "records",
            ) === true)
        );
      }),
  );

/** A project's name in URLs: lowercase letters and digits, joined by single hyphens. */
export const Slug = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  Schema.isMaxLength(64),
);
export type Slug = typeof Slug.Type;

export const toSlug = (value: string) => {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .slice(0, 64)
    .replace(/^-|-$/gu, "");
  return slug || null;
};

export const stepIds = (steps: ReadonlyArray<StepDefinition>) =>
  stepNodes(steps).map(({ step }) => step.id);

/** Steps in order, each with its sub-steps side by side, as a draft starts a workflow. */
export const Steps = Schema.Array(StepDefinition).check(
  Schema.makeFilter((steps) => hasDistinctIds(stepIds(steps)), {
    expected: "distinct step ids, sub-steps included",
  }),
  Schema.makeFilter(
    (steps) => stepNodes(steps).every(({ step }) => hasValidRecordReviews(step.fields)),
    {
      expected: "top-level repeatable record reviews with a linked records field and a text key",
    },
  ),
  Schema.makeFilter(
    (steps) => stepNodes(steps).every(({ step }) => !step.fields.some(isCollectionOnly)),
    { expected: "no link or multiple-choice fields, which only collections hold" },
  ),
);

/**
 * A reusable process: its name and who edits it. Its steps are in its versions; teams use it
 * through projects, each with its own settings and board.
 */
export class Workflow extends Schema.Opaque<Workflow>()(
  Schema.Struct({
    id: StringId,
    name: TrimmedNonEmptyString,
    creatorUserId: StringId,
    /** The people its creator lets edit it. */
    editorUserIds: Schema.Array(StringId),
    isArchived: Schema.Boolean,
  }),
) {}

/**
 * A workflow as one version has it: the chart its tickets run, the views its states show, and the
 * events whoever works on them sends. It is a draft, which a save overwrites, until a project
 * adopts it: then it is frozen for good and the next save makes the following version.
 */
export class WorkflowVersion extends Schema.Opaque<WorkflowVersion>()(
  Schema.Struct({
    id: StringId,
    workflowId: StringId,
    /** 1 for a workflow's first version, one more for each that follows. */
    number: NonNegativeInt,
    /** Counts a draft's saves, so a save or an adoption of an older draft is refused. */
    revision: NonNegativeInt,
    isFrozen: Schema.Boolean,
    chart: Chart,
    events: WorkflowEvents,
    views: Schema.Array(View),
  }),
) {}

/** What of a version says how its tickets go and what they show. */
export type WorkflowDefinition = Pick<WorkflowVersion, "chart" | "events" | "views">;

const stepsByDefinition = new WeakMap<
  ReadonlyArray<View>,
  { readonly chart: Chart; readonly steps: ReadonlyArray<StepDefinition> }
>();
/** The workflow's steps: its views in the order its chart has them, nested as it nests them. */
export const stepsOf = ({
  chart,
  views,
}: Pick<WorkflowVersion, "chart" | "views">): ReadonlyArray<StepDefinition> => {
  const known = stepsByDefinition.get(views);
  if (known?.chart === chart) return known.steps;
  const steps = viewTree(chart, views);
  stepsByDefinition.set(views, { chart, steps });
  return steps;
};

/** The workflow of steps that follow one another, each completed before the next starts. */
export const linearWorkflow = (steps: ReadonlyArray<StepDefinition>): WorkflowDefinition => ({
  chart: linearChart(steps),
  events: {},
  views: stepNodes(steps).map(({ step: { subSteps: _, ...view } }) => view),
});

/** Which earlier step the members of a step can consult after it is completed. */
export const StepHistoryAccess = Schema.Struct({ stepId: StringId, previousStepId: StringId });
export type StepHistoryAccess = typeof StepHistoryAccess.Type;

export const isPreviousStep = (
  steps: ReadonlyArray<Pick<StepDefinition, "id">>,
  { stepId, previousStepId }: StepHistoryAccess,
) => {
  const previous = steps.findIndex(({ id }) => id === previousStepId);
  return previous >= 0 && previous < steps.findIndex(({ id }) => id === stepId);
};

/** Whether a comment mentions the automation titled `title`: `@` and the title, in any case. */
export const mentions = (body: string, title: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}_])@${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`,
    "iu",
  ).test(body);

/** Why entering a step didn't start one of the automations the project runs on its entry. */
export const AutomationSkipReason = Schema.Literals([
  "no_assignee",
  "automation_unavailable",
  "step_too_large",
  "file_unavailable",
]);
export type AutomationSkipReason = typeof AutomationSkipReason.Type;

/** A team's use of a workflow, with its own people, settings and board. */
export class Project extends Schema.Opaque<Project>()(
  Schema.Struct({
    id: StringId,
    workflowId: StringId,
    /** The version new tickets start on; null until the project adopts one. */
    workflowVersionId: Schema.NullOr(StringId),
    name: TrimmedNonEmptyString,
    adminUserIds: Schema.Array(StringId),
    /** Who gets a step when a ticket enters it, by the step's definition id. */
    defaultAssignees: Schema.Record(Schema.String, StringId).check(
      Schema.isPropertyNames(StringId),
    ),
    stepHistoryAccess: Schema.optionalKey(Schema.Array(StepHistoryAccess)),
    slug: Schema.NullOr(Slug),
    isArchived: Schema.Boolean,
  }),
) {}

/** What starts the automation attached to the step: on demand by default. */
export const automationTriggerOf = (
  step: Pick<View, "automationTriggers">,
  automationId: string,
): AutomationTrigger => step.automationTriggers?.[automationId as AutomationId] ?? "on_demand";

const StepStatus = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["working", "completed"]),
    at: Schema.DateTimeUtcFromString,
  }),
  Schema.Struct({
    type: Schema.Literal("blocked"),
    at: Schema.DateTimeUtcFromString,
    reason: TrimmedNonEmptyString,
  }),
]);

const CriterionAssessment = Schema.Struct({
  criterionId: FieldPathSegment,
  status: Schema.Literals(["equal", "very_similar", "less_similar", "different", "missing"]),
  value: Schema.optionalKey(TrimmedNonEmptyString),
  evidence: TrimmedNonEmptyString,
  sourceUrl: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter(isUrlFieldValue, { expected: "an HTTP or HTTPS source URL" }),
    ),
  ),
  isImportant: Schema.optionalKey(Schema.Boolean),
});

const RecordComparison = Schema.Struct({
  sourceRecordKey: TrimmedNonEmptyString,
  /** The page most of the evidence comes from; an assessment's own sourceUrl overrides it. */
  sourceUrl: CriterionAssessment.fields.sourceUrl,
  /** The criteria with evidence; a criterion left out has none and shows as not assessed. */
  assessments: Schema.Array(CriterionAssessment),
});

/** A value proposed for a reviewed field of a step, kept until a member approves or discards it. */
export const Proposal = Schema.Struct({
  id: StringId,
  fieldKey: TrimmedNonEmptyString,
  /** The field's value; for a records field, the key of one more record to link. */
  value: Schema.Json,
  comparison: Schema.optionalKey(RecordComparison),
  sourceRecordKeys: Schema.optionalKey(Schema.UniqueArray(TrimmedNonEmptyString)),
  whyYes: TrimmedNonEmptyString,
  whyNo: Schema.String,
  /** How well it fits, from 0 to 100; the best are reviewed first. */
  score: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  /** The agent, or person, who proposed it. */
  author: StringId,
  /** A discarded value is kept so that nobody proposes it again. */
  isDiscarded: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
});
export type Proposal = typeof Proposal.Type;

const ProposalFilterItem = Schema.Struct({
  proposalId: StringId,
  reason: TrimmedNonEmptyString,
});
type ProposalFilterItem = typeof ProposalFilterItem.Type;

/** One single-decision discrepancy question over open proposals of a reviewed field. */
export const ProposalFilter = Schema.Struct({
  id: StringId,
  fieldKey: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  driftSummary: TrimmedNonEmptyString,
  items: Schema.Array(ProposalFilterItem).check(Schema.isMinLength(1)),
});
export type ProposalFilter = typeof ProposalFilter.Type;

/** One step or sub-step of one ticket. */
export class Step extends Schema.Opaque<Step>()(
  Schema.Struct({
    id: StringId.withConstructorDefault,
    stepDefinitionId: StringId,
    /** The step a sub-step belongs to; null for the workflow's own steps. */
    parentStepId: Schema.NullOr(StringId),
    status: StepStatus,
    /**
     * The event of the workflow that led the ticket here, by its label, and why its sender sent it:
     * absent for a step that just follows another.
     */
    arrival: Schema.optionalKey(
      Schema.Struct({
        label: TrimmedNonEmptyString,
        reason: Schema.NullOr(Schema.String),
        fromStepId: StringId,
        actorId: Schema.NullOr(StringId),
      }),
    ),
    assignee: Schema.NullOr(StringId),
    /** The values assigned to the fields of the step */
    values: FieldValues,
    /** The values proposed for its reviewed fields, open or discarded. */
    proposals: Schema.optionalKey(Schema.Array(Proposal)),
    recordAssociations: Schema.optionalKey(
      Schema.Record(
        TrimmedNonEmptyString,
        Schema.Record(TrimmedNonEmptyString, Schema.UniqueArray(TrimmedNonEmptyString)),
      ),
    ),
    calculation: Schema.optionalKey(StepCalculation),
    /** Ordered discrepancy-filter questions over open proposals, by reviewed field. */
    proposalFilters: Schema.optionalKey(Schema.Array(ProposalFilter)),
    /** Confirmed group entries, by group field and row id. */
    confirmedReviewRows: Schema.optionalKey(Schema.UniqueArray(TrimmedNonEmptyString)),
    /** The automations entering the step was to start that didn't start, each with why. */
    skippedAutomations: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          automationId: AutomationId,
          // Existing skips stored their display message before reason codes were introduced.
          reason: TrimmedNonEmptyString,
          at: Schema.DateTimeUtcFromString,
        }),
      ),
    ),
  }),
) {}

/** Agents only propose a reviewed field's value; groups and files are never reviewed. */
export const isReviewedField = (field: Field) =>
  field.isReviewed === true && field.type !== "group" && field.type !== "file";

const isSameValue = (one: Schema.Json, other: Schema.Json | undefined) =>
  JSON.stringify(one) === JSON.stringify(other);

/**
 * Why `value` can't be proposed for `field` at `key` on `step`: it isn't reviewed, a records field
 * takes one record's key, or the value is already proposed, discarded or held. Null when it can.
 */
export const proposalRefusal = (
  step: Step,
  field: Field,
  key: string,
  value: Schema.Json,
): string | null => {
  if (!isReviewedField(field)) return `${key} isn't reviewed: set its value instead.`;
  if (field.type === "records" && typeof value !== "string")
    return `${key} links records: propose one record's key at a time.`;
  const same = step.proposals?.find(
    (proposal) => proposal.fieldKey === key && isSameValue(proposal.value, value),
  );
  if (same !== undefined)
    return same.isDiscarded
      ? `A member discarded that value for ${key}.`
      : `That value is already proposed for ${key}.`;
  const current = step.values[key];
  const isHeld =
    field.type === "records"
      ? recordKeys(current).includes(value as string)
      : isSameValue(value, current);
  return isHeld ? `${key} already holds that value.` : null;
};

/** The value a field takes when `proposal` is approved: a records field links one more record. */
export const approvedValue = (
  field: Field,
  current: Schema.Json | undefined,
  proposal: Proposal,
) =>
  field.type === "records" ? [...recordKeys(current), proposal.value as string] : proposal.value;

/** The proposals a member still has to review, best first. */
export const openProposals = <P extends Proposal>(proposals: ReadonlyArray<P> = []) =>
  proposals
    .filter((proposal) => !proposal.isDiscarded)
    .toSorted((one, other) => (other.score ?? -1) - (one.score ?? -1));

/** Why `filters` can't be saved for `field` at `fieldKey` on `step`. Null when valid. */
export const proposalFiltersRefusal = (
  step: Step,
  field: Field,
  fieldKey: string,
  filters: ReadonlyArray<Pick<ProposalFilter, "items">>,
): string | null => {
  if (!isReviewedField(field)) return `${fieldKey} isn't reviewed.`;
  const openIds = new Set(
    (step.proposals ?? [])
      .filter((proposal) => !proposal.isDiscarded && proposal.fieldKey === fieldKey)
      .map((proposal) => proposal.id),
  );
  for (const filter of filters) {
    if (filter.items.length === 0) return "Each filter question needs at least one open proposal.";
    const ids = filter.items.map((item) => item.proposalId);
    if (!hasDistinctIds(ids)) return "List each proposal at most once per filter question.";
    if (ids.some((id) => !openIds.has(id)))
      return `Every filter item must reference an open proposal on ${fieldKey}.`;
  }
  return null;
};

/**
 * Applies a batch of proposal approvals and discards on `fieldKey`, returning the updated step and
 * next field value (when any proposal is approved), or why the batch can't be applied.
 */
export const withReviewedProposals = (
  step: Step,
  field: Field,
  fieldKey: string,
  decisions: {
    readonly approveIds: ReadonlyArray<string>;
    readonly discardIds: ReadonlyArray<string>;
  },
): { readonly step: Step; readonly approvedValue?: Schema.Json } | string => {
  const { approveIds, discardIds } = decisions;
  if (approveIds.length === 0 && discardIds.length === 0)
    return "Choose at least one proposal to approve or discard.";
  if (!hasDistinctIds([...approveIds, ...discardIds])) return "List each proposal at most once.";
  if (field.type !== "records" && approveIds.length > 1)
    return `${fieldKey} takes one value at a time.`;
  const openById = new Map(
    (step.proposals ?? [])
      .filter((proposal) => !proposal.isDiscarded && proposal.fieldKey === fieldKey)
      .map((proposal) => [proposal.id, proposal]),
  );
  if ([...approveIds, ...discardIds].some((id) => !openById.has(id)))
    return "One or more selected proposals are no longer open.";
  const approvedSet = new Set(approveIds);
  const discardedSet = new Set(discardIds);
  const nextValue: Schema.Json | undefined =
    approveIds.length === 0
      ? undefined
      : field.type === "records"
        ? [
            ...new Set([
              ...recordKeys(step.values[fieldKey]),
              ...approveIds.map((id) => openById.get(id)!.value as string),
            ]),
          ]
        : approvedValue(field, step.values[fieldKey], openById.get(approveIds[0]!)!);
  const nextProposals = (step.proposals ?? []).flatMap((proposal) => {
    if (approvedSet.has(proposal.id)) return [];
    if (discardedSet.has(proposal.id)) return [{ ...proposal, isDiscarded: true }];
    return [proposal];
  });
  return {
    step:
      field.type === "records"
        ? approveIds.reduce<Step>(
            (next, id) => {
              const proposal = openById.get(id)!;
              const sources = getProposalSourceKeys(proposal);
              return sources.length === 0
                ? next
                : withRecordAssociation(next, fieldKey, proposal.value as string, sources);
            },
            { ...step, proposals: nextProposals },
          )
        : { ...step, proposals: nextProposals },
    ...(nextValue !== undefined ? { approvedValue: nextValue } : {}),
  };
};

/** Older proposals already recorded the one source record to which their assessment belongs. */
export const getProposalSourceKeys = (
  proposal: Pick<Proposal, "sourceRecordKeys" | "comparison">,
) =>
  proposal.sourceRecordKeys ??
  (proposal.comparison === undefined ? [] : [proposal.comparison.sourceRecordKey]);

export const withRecordAssociation = (
  step: Step,
  fieldKey: string,
  recordKey: string,
  sourceKeys: ReadonlyArray<string>,
): Step => ({
  ...step,
  recordAssociations: {
    ...step.recordAssociations,
    [fieldKey]: {
      ...step.recordAssociations?.[fieldKey],
      [recordKey]: [...new Set(sourceKeys)].toSorted(),
    },
  },
});

/**
 * The records fields of the step `definitionId` whose open proposals a later step's calculation
 * reads: their candidates go on unreviewed, so nobody approves them on the step itself.
 */
export const forwardedFieldIds = (steps: ReadonlyArray<StepDefinition>, definitionId: string) =>
  new Set(
    stepNodes(steps).flatMap(({ step }) =>
      Object.values(step.calculator?.inputs ?? {}).flatMap((input) =>
        input.stepId === definitionId && input.records?.includeProposals === true
          ? [input.fieldId]
          : [],
      ),
    ),
  );

/** `step` as the steps after it read it: every open candidate of a forwarded field is linked. */
export const withOpenCandidates = (steps: ReadonlyArray<StepDefinition>, step: Step): Step => {
  const forwarded = forwardedFieldIds(steps, step.stepDefinitionId);
  return openProposals(step.proposals)
    .filter(({ fieldKey }) => forwarded.has(fieldKey))
    .reduce((current, proposal) => {
      const linked = recordKeys(current.values[proposal.fieldKey]);
      if (typeof proposal.value !== "string" || linked.includes(proposal.value)) return current;
      const sourceKeys = getProposalSourceKeys(proposal);
      const next = {
        ...current,
        values: { ...current.values, [proposal.fieldKey]: [...linked, proposal.value] },
      };
      return sourceKeys.length === 0
        ? next
        : withRecordAssociation(next, proposal.fieldKey, proposal.value, sourceKeys);
    }, step);
};

export const retainRecordAssociations = (
  step: Step,
  fieldKey: string,
  keys: ReadonlyArray<string>,
): Step => {
  const current = step.recordAssociations?.[fieldKey];
  if (current === undefined) return step;
  return {
    ...step,
    recordAssociations: {
      ...step.recordAssociations,
      [fieldKey]: Object.fromEntries(Object.entries(current).filter(([key]) => keys.includes(key))),
    },
  };
};

export interface ProposalFilterDraftAnswer {
  readonly decision: "accept" | "exclude";
  /** The exact live proposal IDs shown when this question was answered. */
  readonly shownIds: ReadonlyArray<string>;
  /** Checked proposal IDs when `decision` is `"exclude"`; empty when `"accept"`. */
  readonly excludedIds: ReadonlyArray<string>;
}

export interface EvaluatedProposalFilterStep {
  readonly filter: ProposalFilter;
  /** Items whose proposals are still open and not excluded by an earlier valid answer. */
  readonly liveItems: ReadonlyArray<ProposalFilterItem>;
  /** The saved answer when its `shownIds` still match `liveItems`, otherwise null. */
  readonly answer: ProposalFilterDraftAnswer | null;
  /** True when a prior answer was invalidated because its affected proposals changed. */
  readonly isInvalidated: boolean;
}

const sameIdSet = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((id) => rightSet.has(id));
};

/**
 * Evaluates ordered discrepancy filters against open proposals and draft answers. Exclusions are
 * derived purely from the union of checked IDs in valid answered exclusion steps; any downstream
 * answer whose affected proposals changed is invalidated so the reviewer sees it again.
 */
export const evaluateProposalFilterCascade = (
  open: ReadonlyArray<Pick<Proposal, "id">>,
  filters: ReadonlyArray<ProposalFilter>,
  draftAnswers: Readonly<Record<string, ProposalFilterDraftAnswer>>,
) => {
  const openIds = new Set(open.map((proposal) => proposal.id));
  const excluded = new Set<string>();
  const steps: Array<EvaluatedProposalFilterStep> = [];
  for (const filter of filters) {
    const liveItems = filter.items.filter(
      (item) => openIds.has(item.proposalId) && !excluded.has(item.proposalId),
    );
    if (liveItems.length === 0) continue;
    const liveIds = liveItems.map((item) => item.proposalId);
    const liveSet = new Set(liveIds);
    const raw = draftAnswers[filter.id] ?? null;
    const isValid = raw !== null && sameIdSet(raw.shownIds, liveIds);
    const answer = isValid ? raw : null;
    if (answer?.decision === "exclude") {
      for (const id of answer.excludedIds) {
        if (liveSet.has(id)) excluded.add(id);
      }
    }
    steps.push({ filter, liveItems, answer, isInvalidated: raw !== null && !isValid });
  }
  const excludedIds = [...excluded];
  const inPlayIds = open.map((proposal) => proposal.id).filter((id) => !excluded.has(id));
  const nextUnansweredIndex = steps.findIndex((step) => step.answer === null);
  return { steps, nextUnansweredIndex, excludedIds, inPlayIds };
};

const TicketStatus = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["open", "done"]),
  }),
  Schema.Struct({
    type: Schema.Literal("cancelled"),
    reason: Schema.optionalKey(TrimmedNonEmptyString),
  }),
]);

/** Steps are appended on entry, so every parent precedes its children. */
const hasValidStepReferences = (steps: ReadonlyArray<Step>) => {
  const seen = new Set<string>();
  return steps.every((step) => {
    if (seen.has(step.id) || (step.parentStepId !== null && !seen.has(step.parentStepId)))
      return false;
    seen.add(step.id);
    return true;
  });
};

/**
 * A run of a project's workflow, on the version the project had adopted when it started. Nobody
 * owns a ticket: its steps are owned.
 */
export class Ticket extends Schema.Opaque<Ticket>()(
  Schema.Struct({
    id: StringId,
    projectId: StringId,
    workflowVersionId: StringId,
    title: TrimmedNonEmptyString,
    description: Schema.String,
    status: TicketStatus,
    /** Who started it, the default assignee of its steps; null when started before this was kept. */
    creatorUserId: Schema.NullOr(StringId),
    steps: Schema.Array(Step).check(
      Schema.makeFilter(hasValidStepReferences, {
        expected: "unique steps following their parents",
      }),
    ),
    createdAt: Schema.DateTimeUtcFromString,
  }),
) {}

/**
 * The ticket's step for a step of its workflow. The ticket makes a new one each time it enters that
 * step: what follows reads the latest, and the earlier ones stay as they were left.
 */
export const latestVisit = (ticket: Pick<Ticket, "steps">, stepDefinitionId: string) =>
  ticket.steps.findLast((step) => step.stepDefinitionId === stepDefinitionId);

export const currentStep = (ticket: Ticket) =>
  ticket.steps.find((step) => step.parentStepId === null && step.status.type !== "completed") ??
  null;

/**
 * The step of the workflow the ticket is in or, once closed, was in when it closed: the last step
 * of a done ticket, and where a cancelled one stopped.
 */
export const occupiedStep = (ticket: Ticket) =>
  ticket.steps.findLast((step) => step.parentStepId === null) ?? null;

export class Comment extends Schema.Opaque<Comment>()(
  Schema.Struct({
    id: StringId,
    author: StringId,
    /** As its author wrote it: an agent writes it in English. */
    body: Schema.String,
    /** An agent's comment in the other languages T45 speaks; a person's is as they wrote it. */
    translations: Schema.optionalKey(Translations),
    createdAt: Schema.DateTimeUtcFromString,
    stepId: StringId,
  }),
) {}

const REFUSALS = {
  not_project_admin: "Only the project's admins can do that.",
  step_without_members:
    "Choose at least one active member for every step of that version before adopting it.",
  not_step_member: "Only that step's members can be assigned to it.",
  member_assigned:
    "They are still assigned to this step on open tickets. Reassign or unassign those first.",
  invalid_input:
    "A step's input must be a field of a step that comes earlier in the workflow. Remove the inputs that no longer are.",
  inputs_missing: "The next step can't start: one of its inputs has no value.",
  required_input_missing: "Fill in every required input to start.",
  invalid_step_history: "Previous step access must point to an earlier step of the workflow.",
  slug_taken: "Another project already has that slug.",
  invalid_people_ref: "That person or agent can no longer be given work.",
  no_steps: "This version has no steps yet.",
  not_adopted: "This project hasn't adopted a version of its workflow yet.",
  not_workflow_editor:
    "Only this workflow's creator, its editors and organization admins can change it.",
  stale_draft: "This workflow changed since you opened it. Reload it and make your changes again.",
  invalid_edit: "That change doesn't fit the workflow's steps.",
  invalid_chart: "Tickets couldn't follow this workflow.",
  last_admin: "A project needs at least one active admin.",
  cannot_start_ticket: "You can't start tickets in this project.",
  project_archived: "This project is archived.",
  open_tickets: "This project still has open tickets. Finish or cancel them before archiving it.",
  workflow_archived: "This workflow is archived.",
  ticket_not_open: "This ticket is no longer open.",
  ticket_parked:
    "This ticket couldn't apply an earlier change. Someone who manages it retries or discards that change first.",
  command_reused:
    "That command id was already used for another request: send this one with a new id.",
  step_not_actionable: "This step can't do that right now.",
  step_incomplete: "Fill in every field and complete every sub-step first.",
  record_review_pending:
    "Confirm each linked record's review in Fields before marking this step done.",
  proposals_pending: "Approve or discard every proposal before marking this step done.",
  invalid_record_review: "This record's review could not be confirmed.",
  reason_required: "Give a reason.",
  comment_untranslated:
    "Write the comment in English as body, and give it in German and Italian as translations.",
  invalid_field_value: "That value doesn't fit the field.",
  field_reviewed:
    "Agents only propose this field's value, saying why it fits and why not: use propose_value.",
  invalid_proposal: "That value can't be proposed.",
  invalid_proposal_filters: "Those proposal filters can't be saved.",
  invalid_attachment: "That file can't be attached here.",
  invalid_calculator: "The calculator and its mapped fields do not fit this workflow version.",
  calculated_field: "This field is written by the step calculator.",
  calculation_pending: "The current calculation has no result yet.",
  file_export_failed: "The file couldn't be generated.",
  invalid_calculator_edit: "These changes do not fit a calculation row.",
  invalid_script_edit: "That script change can't be saved.",
  calculation_not_ready: "The current result is not ready to approve.",
  invalid_calculated_item: "These values do not fit this record's fields on the step.",
  calculated_items_incomplete: "Complete or exclude every record before approving the calculation.",
  calculation_changed:
    "The calculation has changed. Review the current results before sending them.",
  invalid_automations:
    "An automation is archived, or its agent can't work on steps or is private to someone other than you and this workflow's creator. Choose another.",
  assignee_left_project:
    "This step's assignee no longer works in this project, so its automations can't answer here. Comment without mentioning them.",
};

export class Refused extends Schema.TaggedError<Refused>()("WorkflowRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
  /** What exactly didn't fit, for a person or an agent to correct it. */
  detail: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.detail === undefined
      ? REFUSALS[this.reason]
      : `${REFUSALS[this.reason]} ${this.detail}`;
  }
}

type Values = Step["values"];

const fieldsComplete = (fields: ReadonlyArray<Field>, values: Values, prefix = ""): boolean =>
  fields.every((field) => {
    const path = prefix ? `${prefix}.${field.id}` : field.id;
    if (field.type !== "group") return holdsData(values[path]);
    const rows = groupRows(field, values[path]);
    return (
      rows.length > 0 &&
      rows.every((rowId) =>
        fieldsComplete(field.fields, values, rowId === null ? path : `${path}.${rowId}`),
      )
    );
  });

/** The values of one entry, with paths relative to the entry. */
export const reviewEntryValues = (values: Values, entryPath: string): Values =>
  Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) =>
      key.startsWith(`${entryPath}.`) ? [[key.slice(entryPath.length + 1), value]] : [],
    ),
  );

const sameValues = (left: Values, right: Values) =>
  Object.keys(left).length === Object.keys(right).length &&
  Object.entries(left).every(([key, value]) => isSameValue(value, right[key]));

/** Each linked record's entry and whether a member confirmed it. */
export const recordReviewsOf = (fields: ReadonlyArray<Field>, step: Step) =>
  fields.flatMap((group) => {
    if (group.type !== "group" || group.recordReview === undefined) return [];
    const { recordsFieldId, recordKeyFieldId } = group.recordReview;
    const rows = rowIds(step.values[group.id]);
    return [
      {
        groupFieldId: group.id,
        ...group.recordReview,
        entries: recordKeys(step.values[recordsFieldId]).map((recordKey) => {
          const matches = rows.filter(
            (row) => step.values[`${group.id}.${row}.${recordKeyFieldId}`] === recordKey,
          );
          const rowId = matches.length === 1 ? matches[0]! : null;
          return {
            recordKey,
            rowId,
            hasDuplicateEntries: matches.length > 1,
            isConfirmed:
              rowId !== null && (step.confirmedReviewRows ?? []).includes(`${group.id}.${rowId}`),
          };
        }),
      },
    ];
  });

/** Eligible entries from records and review fields explicitly passed into this step. */
export const getComparisonSources = (
  mapping: ComparisonCriteria,
  inputs: ReturnType<typeof stepInputFields>,
) => {
  const fromStep = inputs.filter(({ source }) => source.stepDefinitionId === mapping.stepId);
  const input = fromStep.find(({ field }) => field.id === mapping.reviewId);
  if (input?.field.type !== "group" || !input.field.recordReview) return undefined;
  const { recordsFieldId, isConfirmationOptional } = input.field.recordReview;
  const recordsIndex = inputs.findIndex(
    ({ source, field }) =>
      source.id === input.source.id && field.type === "records" && field.id === recordsFieldId,
  );
  const table = input.field.fields.find(({ id }) => id === mapping.tableId);
  if (
    recordsIndex < 0 ||
    table?.type !== "group" ||
    !table.repeatable ||
    mapping.nameId === mapping.valueId ||
    ![mapping.nameId, mapping.valueId].every((id) =>
      table.fields.some((field) => field.id === id && field.type === "text"),
    )
  )
    return undefined;
  const { source, field } = input;
  const entries = recordReviewsOf([field], source)[0]!.entries;
  return {
    recordsIndex,
    records: entries
      .filter((entry) => entry.rowId !== null && (entry.isConfirmed || isConfirmationOptional))
      .map((entry) => {
        const prefix = `${field.id}.${entry.rowId}.${table.id}`;
        const criteria = rowIds(source.values[prefix]).flatMap((id) => {
          const name = source.values[`${prefix}.${id}.${mapping.nameId}`];
          const value = source.values[`${prefix}.${id}.${mapping.valueId}`];
          return typeof name === "string" &&
            name.trim() &&
            typeof value === "string" &&
            value.trim()
            ? [{ id, name, value }]
            : [];
        });
        return { recordKey: entry.recordKey, criteria };
      }),
  };
};

export const getComparisonRefusal = (
  field: Field,
  inputs: ReturnType<typeof stepInputFields>,
  comparison: Proposal["comparison"],
) => {
  if (field.type !== "records" || !field.comparisonCriteria)
    return comparison ? "This field has no comparison criteria." : null;
  const sources = getComparisonSources(field.comparisonCriteria, inputs);
  if (!sources?.records.some((record) => record.criteria.length))
    return comparison ? "There are no comparison criteria available." : null;
  const source = sources.records.find((record) => record.recordKey === comparison?.sourceRecordKey);
  if (!source?.criteria.length || !comparison)
    return "Choose a sourceRecordKey with criteria from get_fields.";
  const ids = comparison.assessments.map((item) => item.criterionId);
  if (!hasDistinctIds(ids) || ids.some((id) => !source.criteria.some((row) => row.id === id)))
    return "Use each criterion id from the selected source at most once.";
  if (comparison.assessments.some((item) => item.status !== "missing" && !item.value))
    return "Provide the candidate value and its evidence for each assessed criterion.";
  return null;
};

/** An edit releases a confirmation when its entry or the record it belongs to changes. */
export const withEditedStepValues = (
  fields: ReadonlyArray<Field>,
  step: Step,
  values: Values,
): Step => {
  const edited = { ...step, values };
  if (step.confirmedReviewRows === undefined) return edited;
  const confirmedReviewRows = recordReviewsOf(fields, edited).flatMap(({ groupFieldId, entries }) =>
    entries.flatMap(({ rowId, isConfirmed }) => {
      const path = `${groupFieldId}.${rowId}`;
      return isConfirmed &&
        sameValues(reviewEntryValues(step.values, path), reviewEntryValues(values, path))
        ? [path]
        : [];
    }),
  );
  return { ...edited, confirmedReviewRows };
};

/** Saves the reviewed values and their confirmation together after checking what the reviewer saw. */
export const confirmRecordEntry = (
  fields: ReadonlyArray<Field>,
  step: Step,
  input: {
    readonly groupFieldId: string;
    readonly recordKey: string;
    readonly rowId: string;
    readonly previousValues: Values | null;
    readonly values: Values;
  },
): Step | string => {
  const group = fields.find((field) => field.id === input.groupFieldId);
  if (group?.type !== "group" || group.recordReview === undefined)
    return "This group has no record review.";
  const { recordKeyFieldId } = group.recordReview;
  const review = recordReviewsOf([group], step)[0]!;
  const entry = review.entries.find(({ recordKey }) => recordKey === input.recordKey);
  if (entry === undefined) return "The record is no longer linked.";
  if (entry.hasDuplicateEntries) return "Keep one entry for this record before confirming it.";
  const rows = rowIds(step.values[group.id]);
  const path = `${group.id}.${input.rowId}`;
  if (
    input.previousValues === null
      ? entry.rowId !== null || rows.includes(input.rowId)
      : entry.rowId !== input.rowId ||
        !sameValues(reviewEntryValues(step.values, path), input.previousValues)
  )
    return "These values changed while you were reviewing them. Reopen the review for the latest values.";
  const rowValues = { ...input.values, [recordKeyFieldId]: input.recordKey };
  const problem = valuesProblem(group.fields, rowValues);
  if (problem !== null) return problem;
  if (!fieldsComplete(group.fields, rowValues)) return "Fill in all values before confirming.";
  const values = {
    ...Object.fromEntries(
      Object.entries(step.values).filter(([key]) => !key.startsWith(`${path}.`)),
    ),
    [group.id]: entry.rowId === null ? [...rows, input.rowId] : rows,
    ...Object.fromEntries(
      Object.entries(rowValues).map(([key, value]) => [`${path}.${key}`, value]),
    ),
  };
  const confirmedReviewRows = [...new Set([...(step.confirmedReviewRows ?? []), path])];
  return { ...step, values, confirmedReviewRows };
};

/**
 * The fields a step takes of earlier steps, each with the ticket's step that holds it; an input
 * whose step the ticket never entered is left out.
 */
const referencedInputFields = (
  steps: ReadonlyArray<StepDefinition>,
  ticket: Ticket,
  definition: StepDefinition,
) =>
  definition.inputs.flatMap((input) => {
    const source = latestVisit(ticket, input.stepId);
    const sourceDefinition = findStep(steps, input.stepId)?.step;
    const field =
      sourceDefinition &&
      ownFields(sourceDefinition).find((candidate) => candidate.id === input.fieldId);
    return source === undefined || field === undefined ? [] : [{ source, field }];
  });

/**
 * What a step reads, each with the ticket's step that holds it: its own provided inputs, then the
 * fields it takes of earlier steps.
 */
export const stepInputFields = (
  steps: ReadonlyArray<StepDefinition>,
  ticket: Ticket,
  definition: StepDefinition,
) => {
  const own = latestVisit(ticket, definition.id);
  return [
    ...(own === undefined
      ? []
      : definition.providedInputs.map(({ field }) => ({ source: own, field }))),
    ...referencedInputFields(steps, ticket, definition),
  ];
};

const requiredInputFields = (definition: StepDefinition) =>
  definition.providedInputs.flatMap(({ field, isRequired }) => (isRequired ? [field] : []));

/** Whether `values` fill every input a ticket can't start without. */
export const hasRequiredInputs = (definition: StepDefinition, values: Values) =>
  fieldsComplete(requiredInputFields(definition), values);

/**
 * A step, and the sub-steps that start with it, are entered only when every input has its value;
 * `false` and `0` are values.
 */
export const stepEntryRefusal = (
  steps: ReadonlyArray<StepDefinition>,
  ticket: Ticket,
  definition: StepDefinition,
) =>
  stepNodes([definition]).every(({ step }) => {
    const filled = referencedInputFields(steps, ticket, step);
    const isOptional = (source: Step, field: Field) =>
      findStep(steps, source.stepDefinitionId)?.step.providedInputs.some(
        (input) => input.field.id === field.id && !input.isRequired,
      ) === true;
    return (
      filled.length === step.inputs.length &&
      filled.every(
        ({ source, field }) =>
          fieldsComplete([field], withOpenCandidates(steps, source).values) ||
          isOptional(source, field),
      )
    );
  })
    ? null
    : ("inputs_missing" as const);

export const isActionable = (step: Step) => step.status.type === "working";

export const isLive = (step: Step) => step.status.type !== "completed";

export interface WorkflowActor {
  readonly id: string;
  readonly isOrgAdmin: boolean;
}

/** Only the admins a project lists cancel its tickets; an organization admin isn't one by role. */
export const isProjectAdmin = (actor: WorkflowActor, project: Project) =>
  project.adminUserIds.includes(actor.id);

/** A project's admins and organization admins set up its people, version and settings. */
export const canManageProject = (actor: WorkflowActor, project: Project) =>
  actor.isOrgAdmin || isProjectAdmin(actor, project);

/** What someone sees of a ticket: all of it, one step of the workflow with its sub-steps, or nothing. */
export type TicketAccess =
  | { readonly type: "all" }
  | { readonly type: "step"; readonly step: Step }
  | null;

/**
 * `memberOf` holds the definition ids of the workflow's steps the person is a member of, in the
 * ticket's project. An open ticket shows to the members of the step it is in, and that step alone.
 * A closed one shows whole to someone who is a member of every step of its version, and otherwise
 * the step it closed in to that step's members. Being an admin shows nothing.
 */
export const ticketAccess = (
  memberOf: ReadonlySet<string>,
  version: WorkflowVersion,
  ticket: Ticket,
): TicketAccess => {
  if (ticket.status.type !== "open" && stepsOf(version).every((step) => memberOf.has(step.id)))
    return { type: "all" };
  const step = occupiedStep(ticket);
  return step !== null && memberOf.has(step.stepDefinitionId) ? { type: "step", step } : null;
};

/** What two accesses show of a ticket alike: a step only when both show it. */
export const intersectTicketAccess = (left: TicketAccess, right: TicketAccess): TicketAccess => {
  if (left === null || right === null) return null;
  if (left.type === "all") return right;
  return right.type === "all" || right.step.id === left.step.id ? left : null;
};

/**
 * The steps every person and agent a call acts for is a member of. An agent's run sees no more of
 * a ticket than each of them does: `ticketAccess` of these is what all their own accesses share.
 */
export const sharedSteps = (memberships: ReadonlyArray<ReadonlySet<string>>) => {
  const [first = new Set<string>(), ...others] = memberships;
  return new Set([...first].filter((stepId) => others.every((steps) => steps.has(stepId))));
};

/** A project must retain an active admin when its administrators change. */
export const lastAdminRefusal = (activeAdminIds: ReadonlyArray<string>) =>
  activeAdminIds.length === 0 ? ("last_admin" as const) : null;

/**
 * Every required field and every sub-step must be complete, and every proposal reviewed, before
 * the step is marked done: a proposal left open would never reach the next step, unless a later
 * step's calculation takes it as a candidate, which then also fills its field.
 */
export const stepCompletionRefusal = (
  steps: ReadonlyArray<StepDefinition>,
  definition: StepDefinition | null,
  ticket: Ticket,
  step: Step,
) => {
  const fields = definition?.fields ?? [];
  const forwarded = forwardedFieldIds(steps, step.stepDefinitionId);
  const reviews = recordReviewsOf(fields, step);
  if (
    reviews.some(
      ({ isConfirmationOptional, entries }) =>
        !isConfirmationOptional && entries.some(({ isConfirmed }) => !isConfirmed),
    )
  )
    return "record_review_pending" as const;
  if (openProposals(step.proposals).some(({ fieldKey }) => !forwarded.has(fieldKey)))
    return "proposals_pending" as const;
  return !fieldsComplete(fields, withOpenCandidates(steps, step).values) ||
    (definition !== null && !hasRequiredInputs(definition, step.values)) ||
    reviews.some(({ entries }) => entries.some(({ rowId }) => rowId === null)) ||
    ticket.steps.some(
      (child) => child.parentStepId === step.id && child.status.type !== "completed",
    )
    ? ("step_incomplete" as const)
    : null;
};

export const stepInTicket = (ticket: Ticket, stepId: string | null) =>
  ticket.steps.find((step) => step.id === stepId) ?? null;

export const childSteps = (
  ticket: Ticket,
  definitions: ReadonlyArray<StepDefinition>,
  step: Step,
) => {
  const order = (findStep(definitions, step.stepDefinitionId)?.step.subSteps ?? []).map(
    (child) => child.id,
  );
  return ticket.steps
    .filter((child) => child.parentStepId === step.id)
    .toSorted(
      (left, right) => order.indexOf(left.stepDefinitionId) - order.indexOf(right.stepDefinitionId),
    );
};

export const ancestorSteps = (ticket: Ticket, step: Step): ReadonlyArray<Step> => {
  const parent = stepInTicket(ticket, step.parentStepId);
  return parent === null ? [] : [parent, ...ancestorSteps(ticket, parent)];
};

/** The step of the workflow that `step` is or sits in; its members are the sub-step's too. */
export const topLevelStep = (ticket: Ticket, step: Step) =>
  ancestorSteps(ticket, step).at(-1) ?? step;

export const canSeeStep = (access: TicketAccess, ticket: Ticket, step: Step) =>
  access !== null && (access.type === "all" || topLevelStep(ticket, step).id === access.step.id);

/**
 * What of a ticket an agent's run sees by its grant's scope, as its ticket views show it: nothing
 * outside the project and ticket it names, so nothing at all without a project, and with a step,
 * what a person on that step sees: the workflow's step it sits in, with its sub-steps. The steps
 * it reads or changes `isInScope` holds tighter. A person's call (no scope) sees what their
 * access shows.
 */
export const scopedAccess = (scope: Scope | null, ticket: Ticket): TicketAccess => {
  if (scope === null) return { type: "all" };
  if (scope.projectId !== ticket.projectId) return null;
  if (scope.ticketId !== undefined && scope.ticketId !== ticket.id) return null;
  if (scope.stepId === undefined) return { type: "all" };
  const step = stepInTicket(ticket, scope.stepId);
  return step === null ? null : { type: "step", step: topLevelStep(ticket, step) };
};

/** Whether a run's scope is the whole project, as starting a ticket there needs: not one ticket of it. */
export const isWholeProjectScope = (scope: Scope, projectId: string) =>
  scope.projectId === projectId && scope.ticketId === undefined && scope.stepId === undefined;

/**
 * Whether workflow step `stepId`'s members consult another: the project's history access lets them,
 * or it is an earlier visit of their own step.
 */
const canConsult = (
  project: Pick<Project, "stepHistoryAccess">,
  version: Pick<WorkflowVersion, "chart" | "views">,
  stepId: string,
  previousStepId: string,
) =>
  stepId === previousStepId ||
  (project.stepHistoryAccess ?? []).some(
    (permission) =>
      permission.stepId === stepId &&
      permission.previousStepId === previousStepId &&
      isPreviousStep(stepsOf(version), permission),
  );

/** The page of a completed step may also be read through the project's explicit history access. */
export const canReadStepHistory = (
  access: TicketAccess,
  project: Pick<Project, "stepHistoryAccess">,
  version: Pick<WorkflowVersion, "chart" | "views">,
  ticket: Ticket,
  step: Step,
) => {
  if (access?.type !== "step" || step.status.type !== "completed") return false;
  const root = topLevelStep(ticket, step);
  return (
    root.status.type === "completed" &&
    canConsult(project, version, access.step.stepDefinitionId, root.stepDefinitionId)
  );
};

/**
 * Whether a run's scope lets it read a ticket's step: as `scopedAccess` bounds it, and with a step
 * only that step, the steps in it and the done steps its workflow step's history access consults,
 * so a run on a sub-step leaves the step it sits in and its siblings alone.
 */
export const isInScope = (
  scope: Scope | null,
  project: Pick<Project, "stepHistoryAccess">,
  version: Pick<WorkflowVersion, "chart" | "views">,
  ticket: Ticket,
  step: Step,
) => {
  const bound = scopedAccess(scope, ticket);
  const held = scope?.stepId;
  return (
    (canSeeStep(bound, ticket, step) &&
      (held === undefined ||
        [step, ...ancestorSteps(ticket, step)].some(({ id }) => id === held))) ||
    canReadStepHistory(bound, project, version, ticket, step)
  );
};

/**
 * Whether people on the workflow steps `memberOf` work on or consult a ticket step wherever the
 * ticket stands: they are members of the workflow step it sits in, or, once that is done, of one
 * the project's history access lets consult it. Unlike seeing the step, it doesn't end when the
 * ticket moves on.
 */
export const canWorkOnOrConsultStep = (
  memberOf: ReadonlySet<string>,
  project: Pick<Project, "stepHistoryAccess">,
  version: Pick<WorkflowVersion, "chart" | "views">,
  ticket: Ticket,
  step: Step,
) => {
  const root = topLevelStep(ticket, step);
  return (
    memberOf.has(root.stepDefinitionId) ||
    (root.status.type === "completed" &&
      [...memberOf].some((stepId) => canConsult(project, version, stepId, root.stepDefinitionId)))
  );
};

/**
 * The steps `userId` is assigned to under the workflow's step `stepDefinitionId`, sub-steps
 * included and completed ones too: while a ticket is open they keep that person a member.
 */
export const stepsAssignedUnder = (ticket: Ticket, stepDefinitionId: string, userId: string) =>
  ticket.steps.filter(
    (step) =>
      step.assignee === userId && topLevelStep(ticket, step).stepDefinitionId === stepDefinitionId,
  );

export const putTicketStep = (ticket: Ticket, step: Step): Ticket => {
  const index = ticket.steps.findIndex((candidate) => candidate.id === step.id);
  return { ...ticket, steps: index < 0 ? [...ticket.steps, step] : ticket.steps.with(index, step) };
};

/**
 * What a new visit to a step goes on from: all its last visit left, but for what people approved or
 * confirmed there, which is asked again.
 */
export const carriedVisit = ({
  values,
  proposals,
  recordAssociations,
  proposalFilters,
  calculation,
}: Step): Pick<
  Step,
  "values" | "proposals" | "recordAssociations" | "proposalFilters" | "calculation"
> => ({
  values,
  ...(proposals === undefined ? {} : { proposals }),
  ...(recordAssociations === undefined ? {} : { recordAssociations }),
  ...(proposalFilters === undefined ? {} : { proposalFilters }),
  ...(calculation === undefined
    ? {}
    : { calculation: Struct.omit(calculation, ["approvedRevision"]) }),
});

/** The ticket with its open visits to these steps ended; the last event of all finishes it. */
export const endVisits = (
  ticket: Ticket,
  stepDefinitionIds: ReadonlyArray<string>,
  isFinishing: boolean,
  at: DateTime.Utc,
): Ticket => ({
  ...ticket,
  steps: ticket.steps.map((step) =>
    isLive(step) && stepDefinitionIds.includes(step.stepDefinitionId)
      ? { ...step, status: { type: "completed", at } }
      : step,
  ),
  ...(isFinishing ? { status: { type: "done" } } : {}),
});

/**
 * Only the members of the first step of the adopted version start tickets; `adopted` is null
 * before the project's first adoption. No admin role stands in for that membership.
 */
export const ticketStartRefusal = (
  memberOf: ReadonlySet<string>,
  project: Project,
  adopted: WorkflowVersion | null,
) => {
  const first = adopted === null ? undefined : stepsOf(adopted)[0];
  if (first === undefined) return "not_adopted";
  if (project.isArchived) return "project_archived";
  return memberOf.has(first.id) ? null : "cannot_start_ticket";
};

/** A workflow's creator, the editors they added and organization admins change it. */
export const canEditWorkflow = (actor: WorkflowActor, workflow: Workflow) =>
  actor.isOrgAdmin ||
  workflow.creatorUserId === actor.id ||
  workflow.editorUserIds.includes(actor.id);

/** Only the creator and organization admins say who else edits a workflow. */
export const canSetWorkflowEditors = (actor: WorkflowActor, workflow: Workflow) =>
  actor.isOrgAdmin || workflow.creatorUserId === actor.id;

/**
 * Whether `userId` may attach an automation of `agent` to a step of `workflow`: the agent works
 * steps, is theirs to use and, while private, belongs to the workflow's creator.
 */
export const canAttachAgent = (
  agent: Pick<Agent, "status" | "creatorUserId" | "isPublished">,
  workflow: Workflow,
  userId: string,
  capabilities: ReadonlyArray<Pick<Capability, "requiredContext">>,
) =>
  canWorkSteps(agent, capabilities) &&
  canUse(agent, userId) &&
  (agent.isPublished || agent.creatorUserId === workflow.creatorUserId);

/** A step automation needs a capability that consumes its step context. */
export const canWorkSteps = (
  agent: Pick<Agent, "status">,
  capabilities: ReadonlyArray<Pick<Capability, "requiredContext">>,
) =>
  agent.status === "active" &&
  capabilities.some((capability) => capability.requiredContext?.includes("stepId"));

const stepRef = { stepId: StringId };

/**
 * One change to a version's steps. Steps and a step's own fields are named by id: renaming or
 * moving one keeps its id, and nothing moves a sub-step to another parent.
 */
export const WorkflowEdit = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("add_step"),
    /** An id no version of the workflow ever had. */
    ...stepRef,
    /** The step it becomes a sub-step of; null for a step of the workflow itself. */
    parentStepId: Schema.NullOr(StringId),
    index: NonNegativeInt,
    name: TrimmedNonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("remove_step"), ...stepRef }),
  Schema.Struct({
    type: Schema.Literal("set_step_calculator"),
    ...stepRef,
    calculator: Schema.NullOr(StepCalculator),
  }),
  Schema.Struct({
    type: Schema.Literal("set_step_flow"),
    ...stepRef,
    flow: Schema.NullOr(StepFlow),
  }),
  Schema.Struct({
    type: Schema.Literal("set_calculator_labels"),
    ...stepRef,
    labels: CalculatorLabels,
  }),
  Schema.Struct({ type: Schema.Literal("rename_step"), ...stepRef, name: TrimmedNonEmptyString }),
  /** The workflow's own events, all of them: what leads on from its steps besides their being done. */
  Schema.Struct({ type: Schema.Literal("set_events"), events: WorkflowEvents }),
  /** Replaces the whole chart, whose states show the same views: how the ticket goes through them. */
  Schema.Struct({ type: Schema.Literal("set_chart"), chart: Chart }),
  Schema.Struct({
    type: Schema.Literal("set_automation_trigger"),
    ...stepRef,
    automationId: AutomationId,
    trigger: AutomationTrigger,
  }),
  /** Moves the step among its siblings. */
  Schema.Struct({ type: Schema.Literal("move_step"), ...stepRef, index: NonNegativeInt }),
  Schema.Struct({
    type: Schema.Literal("set_step_instructions"),
    ...stepRef,
    instructions: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("set_step_summary"), ...stepRef, summary: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("set_title_placeholder"),
    ...stepRef,
    titlePlaceholder: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("set_step_done_when_approved"),
    ...stepRef,
    isDoneWhenApproved: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("add_field"),
    ...stepRef,
    index: NonNegativeInt,
    field: Field,
  }),
  Schema.Struct({ type: Schema.Literal("remove_field"), ...stepRef, fieldId: FieldPathSegment }),
  /** Replaces the step's field that has this field's id; a group comes with its own fields. */
  Schema.Struct({ type: Schema.Literal("change_field"), ...stepRef, field: Field }),
  Schema.Struct({
    type: Schema.Literal("move_field"),
    ...stepRef,
    fieldId: FieldPathSegment,
    index: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literals(["attach_automation", "detach_automation"]),
    ...stepRef,
    automationId: AutomationId,
  }),
  Schema.Struct({
    type: Schema.Literals(["bind_input", "unbind_input"]),
    ...stepRef,
    input: StepInput,
  }),
  Schema.Struct({
    type: Schema.Literal("set_provided_inputs"),
    ...stepRef,
    inputs: Schema.Array(ProvidedInput),
  }),
]);
export type WorkflowEdit = typeof WorkflowEdit.Type;

type Views = ReadonlyArray<View>;

const placeAt = <A>(list: ReadonlyArray<A>, index: number, entry: A) =>
  index > list.length ? null : list.toSpliced(index, 0, entry);

const moveTo = <A>(list: ReadonlyArray<A>, from: number, to: number) =>
  from < 0 || to >= list.length ? null : list.toSpliced(from, 1).toSpliced(to, 0, list[from]!);

export const isSameInput = (input: StepInput) => (other: StepInput) =>
  other.stepId === input.stepId && other.fieldId === input.fieldId;

const applyWorkflowEdit = (
  definition: WorkflowDefinition,
  edit: WorkflowEdit,
): WorkflowDefinition | null => {
  const { chart, views } = definition;
  const fieldIndex = (view: View, fieldId: string) =>
    view.fields.findIndex((field) => field.id === fieldId);
  const withFields = (fields: ReadonlyArray<Field> | null) => (fields === null ? null : { fields });
  const withChart = (next: Chart | null) => (next === null ? null : { ...definition, chart: next });
  const changeView = (stepId: string, change: (view: View) => Partial<View> | null) => {
    const index = views.findIndex(({ id }) => id === stepId);
    const changed = index < 0 ? null : change(views[index]!);
    return changed === null
      ? null
      : { ...definition, views: views.with(index, { ...views[index]!, ...changed }) };
  };
  /** The view without one of its settings. */
  const clearOf = (stepId: string, key: "calculator" | "flow") => {
    const index = views.findIndex(({ id }) => id === stepId);
    if (index < 0) return null;
    const { [key]: _, ...view } = views[index]!;
    return { ...definition, views: views.with(index, view) };
  };
  switch (edit.type) {
    case "add_step": {
      const next = addStep(chart, edit.parentStepId, edit.index, edit.stepId);
      const added: View = {
        id: edit.stepId,
        name: edit.name,
        instructions: "",
        fields: [],
        inputs: [],
        providedInputs: [],
        automationIds: [],
      };
      return next === null ? null : { ...definition, chart: next, views: [...views, added] };
    }
    case "remove_step": {
      const next = removeStep(chart, edit.stepId);
      if (next === null) return null;
      const shown = new Set(viewStates(next).map(({ viewId }) => viewId));
      return { ...definition, chart: next, views: views.filter(({ id }) => shown.has(id)) };
    }
    case "move_step":
      return withChart(moveStep(chart, edit.stepId, edit.index));
    case "set_events":
      return { ...definition, events: edit.events };
    case "set_chart":
      return { ...definition, chart: edit.chart };
    case "set_automation_trigger":
      return changeView(edit.stepId, ({ automationIds, automationTriggers }) =>
        automationIds.includes(edit.automationId)
          ? { automationTriggers: { ...automationTriggers, [edit.automationId]: edit.trigger } }
          : null,
      );
    case "set_step_calculator": {
      const { calculator } = edit;
      return calculator === null
        ? clearOf(edit.stepId, "calculator")
        : changeView(edit.stepId, () => ({ calculator }));
    }
    case "set_step_flow": {
      const { flow } = edit;
      return flow === null
        ? clearOf(edit.stepId, "flow")
        : changeView(edit.stepId, () => ({ flow }));
    }
    case "set_calculator_labels":
      return changeView(edit.stepId, ({ calculator }) =>
        calculator === undefined ? null : { calculator: { ...calculator, labels: edit.labels } },
      );
    case "rename_step":
      return changeView(edit.stepId, () => ({ name: edit.name }));
    case "set_step_instructions":
      return changeView(edit.stepId, () => ({ instructions: edit.instructions }));
    case "set_step_summary":
      return changeView(edit.stepId, () => ({ summary: edit.summary }));
    case "set_title_placeholder":
      return changeView(edit.stepId, () => ({ titlePlaceholder: edit.titlePlaceholder }));
    case "set_step_done_when_approved":
      return changeView(edit.stepId, () => ({ isDoneWhenApproved: edit.isDoneWhenApproved }));
    case "add_field":
      return changeView(edit.stepId, (view) =>
        withFields(placeAt(view.fields, edit.index, edit.field)),
      );
    case "remove_field":
      return changeView(edit.stepId, (view) => {
        const index = fieldIndex(view, edit.fieldId);
        return withFields(index < 0 ? null : view.fields.toSpliced(index, 1));
      });
    case "change_field":
      return changeView(edit.stepId, (view) => {
        const index = fieldIndex(view, edit.field.id);
        return withFields(index < 0 ? null : view.fields.with(index, edit.field));
      });
    case "move_field":
      return changeView(edit.stepId, (view) =>
        withFields(moveTo(view.fields, fieldIndex(view, edit.fieldId), edit.index)),
      );
    case "attach_automation":
      return changeView(edit.stepId, ({ automationIds }) =>
        automationIds.includes(edit.automationId)
          ? null
          : { automationIds: [...automationIds, edit.automationId] },
      );
    case "detach_automation":
      return changeView(edit.stepId, ({ automationIds, automationTriggers }) =>
        automationIds.includes(edit.automationId)
          ? {
              automationIds: automationIds.filter((id) => id !== edit.automationId),
              ...(automationTriggers === undefined
                ? {}
                : { automationTriggers: Struct.omit(automationTriggers, [edit.automationId]) }),
            }
          : null,
      );
    case "bind_input":
      return changeView(edit.stepId, ({ inputs }) =>
        inputs.some(isSameInput(edit.input)) ? null : { inputs: [...inputs, edit.input] },
      );
    case "unbind_input":
      return changeView(edit.stepId, ({ inputs }) =>
        inputs.some(isSameInput(edit.input))
          ? { inputs: inputs.filter((input) => !isSameInput(edit.input)(input)) }
          : null,
      );
    case "set_provided_inputs":
      return changeView(edit.stepId, () => ({ providedInputs: edit.inputs }));
  }
};

const decodeSteps = Schema.decodeUnknownOption(Steps);

/**
 * The workflow after the edits, applied in order; null when one doesn't fit it or the result's
 * steps aren't valid. `usedStepIds` are the ids every version of the workflow ever had, which a
 * new step can't take: a step that left never comes back under another parent.
 */
export const applyWorkflowEdits = (
  definition: WorkflowDefinition,
  edits: ReadonlyArray<WorkflowEdit>,
  usedStepIds: ReadonlyArray<string>,
): WorkflowDefinition | null => {
  const taken = new Set(usedStepIds);
  let next: WorkflowDefinition | null = definition;
  for (const edit of edits) {
    if (edit.type === "add_step") {
      if (taken.has(edit.stepId)) return null;
      taken.add(edit.stepId);
    }
    next = applyWorkflowEdit(next, edit);
    if (next === null) return null;
  }
  return Option.isSome(decodeSteps(stepsOf(next))) ? next : null;
};

/** Why the workflow's chart can't run, or null when it can. */
export const definitionProblem = ({ chart, events, views }: WorkflowDefinition) =>
  findWorkflowProblem(
    chart,
    events,
    views.map(({ id }) => id),
  );

const encodeViews = Schema.encodeSync(Schema.Array(View));
const decodeViews = Schema.decodeUnknownSync(Schema.Array(View));

type FieldLayout = {
  readonly layout?: Layout | undefined;
  readonly columns?: RecordTableColumns | undefined;
};

/** Each table's presentation, by the field path and, for records, the linked collection. */
const recordLayoutKey = (path: string, field: Extract<Field, { type: "records" }>) =>
  `records:${path}/${field.id}/${field.collectionId}`;

const fieldLayouts = (views: Views): ReadonlyMap<string, FieldLayout> => {
  const ofFields = (
    fields: ReadonlyArray<Field>,
    path: string,
  ): ReadonlyArray<readonly [string, FieldLayout]> =>
    fields.flatMap<readonly [string, FieldLayout]>((field) => {
      if (field.type === "records")
        return [[recordLayoutKey(path, field), { columns: field.recordTableColumns }]];
      if (field.type !== "group") return [];
      const key = `${path}/${field.id}`;
      return [[key, { layout: field.layout }], ...ofFields(field.fields, key)];
    });
  return new Map(views.flatMap((view) => ofFields(view.fields, view.id)));
};

/** The fields whose layout `edited` changes from `saved`'s, each with its new layout. */
export const changedLayouts = (saved: Views, edited: Views) => {
  const was = fieldLayouts(saved);
  return new Map(
    [...fieldLayouts(edited)].filter(
      ([key, layout]) => JSON.stringify(layout) !== JSON.stringify(was.get(key) ?? {}),
    ),
  );
};

/** The views with each field in `layouts` taking the presentation given there. */
export const setLayouts = (views: Views, layouts: ReadonlyMap<string, FieldLayout>): Views => {
  if (layouts.size === 0) return views;
  const ofFields = (fields: ReadonlyArray<Field>, path: string): ReadonlyArray<Field> =>
    fields.map((field) => {
      if (field.type === "records") {
        const selection = layouts.get(recordLayoutKey(path, field));
        if (selection === undefined) return field;
        const { recordTableColumns: _, ...rest } = field;
        return selection.columns === undefined
          ? rest
          : { ...rest, recordTableColumns: selection.columns };
      }
      if (field.type !== "group") return field;
      const key = `${path}/${field.id}`;
      const { layout, ...rest } = field;
      const selection = layouts.get(key);
      const next = selection === undefined ? layout : selection.layout;
      return { ...rest, fields: ofFields(field.fields, key), ...(next && { layout: next }) };
    });
  return decodeViews(views.map((view) => ({ ...view, fields: ofFields(view.fields, view.id) })));
};

type CalculatorPresentation = {
  readonly labels?: CalculatorLabels | undefined;
  readonly exportAutomationId?: StepCalculator["exportAutomationId"];
  readonly exportTemplateId?: StepCalculator["exportTemplateId"];
};

const calculatorPresentationOf = (views: Views) =>
  new Map(
    views.flatMap(({ id, calculator }) =>
      calculator === undefined
        ? []
        : [
            [
              JSON.stringify([id, calculator.id, calculator.version]),
              {
                labels: calculator.labels,
                exportAutomationId: calculator.exportAutomationId,
                exportTemplateId: calculator.exportTemplateId,
              },
            ] as const,
          ],
    ),
  );

export const changedCalculatorPresentation = (saved: Views, edited: Views) => {
  const before = calculatorPresentationOf(saved);
  const changes = new Map<string, CalculatorPresentation>();
  for (const [key, after] of calculatorPresentationOf(edited)) {
    const previous = before.get(key);
    const hasChangedLabels = JSON.stringify(previous?.labels) !== JSON.stringify(after.labels);
    const hasChangedExport =
      previous?.exportAutomationId !== after.exportAutomationId ||
      previous?.exportTemplateId !== after.exportTemplateId;
    if (hasChangedLabels || hasChangedExport)
      changes.set(key, {
        ...(hasChangedLabels && { labels: after.labels }),
        ...(hasChangedExport && {
          exportAutomationId: after.exportAutomationId,
          exportTemplateId: after.exportTemplateId,
        }),
      });
  }
  return changes;
};

export const setCalculatorPresentation = (
  views: Views,
  changes: ReadonlyMap<string, CalculatorPresentation>,
): Views =>
  views.map((view) => {
    const { calculator } = view;
    const next =
      calculator === undefined
        ? undefined
        : changes.get(JSON.stringify([view.id, calculator.id, calculator.version]));
    if (calculator === undefined || next === undefined) return view;
    const { labels, exportAutomationId, exportTemplateId, ...binding } = calculator;
    const presentation = { labels, exportAutomationId, exportTemplateId, ...next };
    return {
      ...view,
      calculator: {
        ...binding,
        ...(presentation.labels === undefined ? {} : { labels: presentation.labels }),
        ...(presentation.exportAutomationId === undefined
          ? {}
          : { exportAutomationId: presentation.exportAutomationId }),
        ...(presentation.exportTemplateId === undefined
          ? {}
          : { exportTemplateId: presentation.exportTemplateId }),
      },
    };
  });

/**
 * Whether the edits changed layouts and calculator settings alone, which control presentation across
 * versions of the same step.
 */
export const isLayoutChangeOnly = (saved: WorkflowDefinition, edited: WorkflowDefinition) =>
  JSON.stringify([saved.chart, saved.events]) === JSON.stringify([edited.chart, edited.events]) &&
  JSON.stringify(
    encodeViews(
      setCalculatorPresentation(
        setLayouts(edited.views, fieldLayouts(saved.views)),
        calculatorPresentationOf(saved.views),
      ),
    ),
  ) === JSON.stringify(encodeViews(saved.views));
