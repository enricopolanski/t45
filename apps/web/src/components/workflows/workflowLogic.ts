import type { Message } from "~/i18n/locale";
import { Chart, transitionsOf } from "@t45/contracts/models/Chart";
import {
  applyWorkflowEdits,
  automationTriggerOf,
  isSameInput,
  linearWorkflow,
  type StepDefinition,
  type StepDefinitionEncoded,
  type StepInput,
  Steps,
  stepsOf,
  type WorkflowDefinition,
  type WorkflowEdit,
} from "@t45/contracts/models/Workflow";
import {
  findWorkflowProblem,
  isReservedEvent,
  viewStates,
  viewTree,
  WorkflowEvents,
} from "@t45/contracts/models/WorkflowChart";
import { Field } from "@t45/contracts/models/Field";
import * as Schema from "effect/Schema";

import { randomUUID } from "../../lib/utils";

export type DraftField = typeof Field.Encoded;
export type FieldType = DraftField["type"];
export type DraftStep = StepDefinitionEncoded;

/** A workflow's version as it's edited: its chart, the events it takes and the views it shows. */
export interface EditedWorkflow {
  readonly chart: Chart;
  readonly events: WorkflowEvents;
  readonly views: ReadonlyArray<Omit<DraftStep, "subSteps">>;
}

export const cleanSteps = Schema.decodeSync(Steps);
const cleanEvents = Schema.decodeSync(WorkflowEvents);

/** The draft's steps, in the order its chart has them and nested as it nests them. */
export const draftSteps = ({ chart, views }: EditedWorkflow): ReadonlyArray<DraftStep> =>
  viewTree(chart, views);

const flatViews = (steps: ReadonlyArray<DraftStep>): EditedWorkflow["views"] =>
  steps.flatMap(({ subSteps, ...view }) => [view, ...flatViews(subSteps)]);

/** The step with nothing but its place, to tell how two lists of steps differ in that. */
const outline = ({ id, subSteps }: DraftStep): StepDefinition => ({
  id,
  name: id,
  instructions: "",
  fields: [],
  inputs: [],
  providedInputs: [],
  automationIds: [],
  subSteps: subSteps.map(outline),
});

/** The draft with these steps: its chart adds, removes and moves what they do, the rest kept. */
export const withSteps = (
  draft: EditedWorkflow,
  steps: ReadonlyArray<DraftStep>,
): EditedWorkflow => {
  const was = draftSteps(draft).map(outline);
  const { views } = linearWorkflow(was);
  const edits = editsBetween(was, steps.map(outline));
  const { chart } = applyWorkflowEdits({ ...draft, views }, edits, []) ?? draft;
  return { ...draft, chart, views: flatViews(steps) };
};

/** Why tickets couldn't follow the draft, or null when they can. */
export const draftProblem = ({ chart, events, views }: EditedWorkflow) =>
  findWorkflowProblem(
    chart,
    events,
    views.map(({ id }) => id),
  );

/** The edits that turn the saved version into the draft. */
export const draftEdits = (
  saved: WorkflowDefinition,
  draft: EditedWorkflow,
): ReadonlyArray<WorkflowEdit> => {
  const steps = editsBetween(stepsOf(saved), cleanSteps(draftSteps(draft)));
  const events = cleanEvents(draft.events);
  const stepped = applyWorkflowEdits(saved, steps, [])?.chart;
  return [
    ...steps,
    ...(JSON.stringify(events) === JSON.stringify(saved.events)
      ? []
      : [{ type: "set_events" as const, events }]),
    ...(JSON.stringify(stepped) === JSON.stringify(draft.chart)
      ? []
      : [{ type: "set_chart" as const, chart: draft.chart }]),
  ];
};

/** The draft without the events no step of it takes any more. */
export const withoutUnusedEvents = (draft: EditedWorkflow): EditedWorkflow => {
  const taken = new Set(
    viewStates(draft.chart).flatMap(({ state }) => Object.keys(state.on ?? {})),
  );
  return {
    ...draft,
    events: Object.fromEntries(Object.entries(draft.events).filter(([event]) => taken.has(event))),
  };
};

/** An event's name from its label, unlike those the workflow has: "Send back" is SEND_BACK. */
export const eventName = (label: string, events: WorkflowEvents) => {
  const words = label
    .normalize("NFD")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .replaceAll(" ", "_")
    .toUpperCase();
  const name = /^[A-Z]/.test(words) ? words : `EVENT_${words}`;
  const isTaken = (candidate: string) =>
    isReservedEvent(candidate) || events[candidate] !== undefined;
  let free = name;
  for (let count = 2; isTaken(free); count += 1) free = `${name}_${count}`;
  return free;
};

/** Where a transition leads when that is all it says; undefined when the chart says more. */
export const plainTarget = (transitions: NonNullable<StepOn[string]>) => {
  const [transition, ...others] = transitionsOf(transitions);
  return others.length === 0 &&
    typeof transition?.target === "string" &&
    Object.keys(transition).length === 1
    ? transition.target
    : undefined;
};
type StepOn = NonNullable<Chart["states"][string]["on"]>;

const isSameField = Schema.toEquivalence(Field);

/**
 * The edits that reorder the list `was` into `now`, by id: whatever is new is added in its place,
 * and an entry out of place is moved there. `ids` is the list as the edits so far leave it.
 */
function placeEntries<A extends { readonly id: string }>(
  was: ReadonlyArray<A>,
  now: ReadonlyArray<A>,
  edit: {
    readonly add: (entry: A, index: number) => WorkflowEdit;
    readonly move: (id: string, index: number) => WorkflowEdit;
  },
) {
  const ids = was.map((entry) => entry.id).filter((id) => now.some((entry) => entry.id === id));
  return now.flatMap((entry, index) => {
    if (ids[index] === entry.id) return [];
    const from = ids.indexOf(entry.id);
    if (from >= 0) ids.splice(from, 1);
    ids.splice(index, 0, entry.id);
    return [from < 0 ? edit.add(entry, index) : edit.move(entry.id, index)];
  });
}

function calculatorEdits(
  stepId: string,
  saved: StepDefinition["calculator"],
  edited: StepDefinition["calculator"],
): ReadonlyArray<WorkflowEdit> {
  const binding = (calculator: StepDefinition["calculator"]) => {
    if (calculator === undefined) return undefined;
    const { labels: _labels, ...mapping } = calculator;
    return mapping;
  };
  if (JSON.stringify(binding(saved)) !== JSON.stringify(binding(edited)))
    return [{ type: "set_step_calculator", stepId, calculator: edited ?? null }];

  const labels = edited?.labels;
  return labels !== undefined && JSON.stringify(labels) !== JSON.stringify(saved?.labels)
    ? [{ type: "set_calculator_labels" as const, stepId, labels }]
    : [];
}

/**
 * The edits that turn the saved steps `was` into `now`. A step or field in both keeps its id; what
 * `now` lacks is removed, and what it adds is added under the id the editor gave it.
 */
export function editsBetween(
  saved: ReadonlyArray<StepDefinition>,
  edited: ReadonlyArray<StepDefinition>,
): ReadonlyArray<WorkflowEdit> {
  const ofSteps = (
    parentStepId: string | null,
    was: ReadonlyArray<StepDefinition>,
    now: ReadonlyArray<StepDefinition>,
  ): ReadonlyArray<WorkflowEdit> => [
    ...was
      .filter((old) => !now.some((step) => step.id === old.id))
      .map((old) => ({ type: "remove_step" as const, stepId: old.id })),
    ...placeEntries(was, now, {
      add: (step, index) => ({
        type: "add_step",
        stepId: step.id,
        parentStepId,
        index,
        name: step.name,
      }),
      move: (stepId, index) => ({ type: "move_step", stepId, index }),
    }),
    ...now.flatMap((step) => ofStep(was.find((old) => old.id === step.id) ?? null, step)),
  ];
  const ofStep = (
    old: StepDefinition | null,
    step: StepDefinition,
  ): ReadonlyArray<WorkflowEdit> => {
    const stepId = step.id;
    const fields = old?.fields ?? [];
    return [
      ...(old !== null && old.name !== step.name
        ? [{ type: "rename_step" as const, stepId, name: step.name }]
        : []),
      ...((old?.instructions ?? "") !== step.instructions
        ? [{ type: "set_step_instructions" as const, stepId, instructions: step.instructions }]
        : []),
      ...((old?.summary ?? "") !== (step.summary ?? "")
        ? [{ type: "set_step_summary" as const, stepId, summary: step.summary ?? "" }]
        : []),
      ...((old?.titlePlaceholder ?? "") !== (step.titlePlaceholder ?? "")
        ? [
            {
              type: "set_title_placeholder" as const,
              stepId,
              titlePlaceholder: step.titlePlaceholder ?? "",
            },
          ]
        : []),
      ...((old?.isDoneWhenApproved ?? false) !== (step.isDoneWhenApproved ?? false)
        ? [
            {
              type: "set_step_done_when_approved" as const,
              stepId,
              isDoneWhenApproved: step.isDoneWhenApproved ?? false,
            },
          ]
        : []),
      ...fields
        .filter((field) => !step.fields.some((kept) => kept.id === field.id))
        .map((field) => ({ type: "remove_field" as const, stepId, fieldId: field.id })),
      ...placeEntries(fields, step.fields, {
        add: (field, index) => ({ type: "add_field", stepId, index, field }),
        move: (fieldId, index) => ({ type: "move_field", stepId, fieldId, index }),
      }),
      ...step.fields.flatMap((field) => {
        const before = fields.find((candidate) => candidate.id === field.id);
        return before === undefined || isSameField(before, field)
          ? []
          : [{ type: "change_field" as const, stepId, field }];
      }),
      ...(JSON.stringify(old?.providedInputs ?? []) !== JSON.stringify(step.providedInputs)
        ? [{ type: "set_provided_inputs" as const, stepId, inputs: step.providedInputs }]
        : []),
      ...(old?.inputs ?? [])
        .filter((input) => !step.inputs.some(isSameInput(input)))
        .map((input) => ({ type: "unbind_input" as const, stepId, input })),
      ...step.inputs
        .filter((input) => !old?.inputs.some(isSameInput(input)))
        .map((input) => ({ type: "bind_input" as const, stepId, input })),
      ...calculatorEdits(stepId, old?.calculator, step.calculator),
      ...(JSON.stringify(old?.flow ?? null) !== JSON.stringify(step.flow ?? null)
        ? [{ type: "set_step_flow" as const, stepId, flow: step.flow ?? null }]
        : []),
      ...(old?.automationIds ?? [])
        .filter((automationId) => !step.automationIds.includes(automationId))
        .map((automationId) => ({ type: "detach_automation" as const, stepId, automationId })),
      ...step.automationIds
        .filter((automationId) => !old?.automationIds.includes(automationId))
        .map((automationId) => ({ type: "attach_automation" as const, stepId, automationId })),
      ...step.automationIds.flatMap((automationId) => {
        const trigger = automationTriggerOf(step, automationId);
        return trigger === automationTriggerOf(old ?? {}, automationId)
          ? []
          : [{ type: "set_automation_trigger" as const, stepId, automationId, trigger }];
      }),
      ...ofSteps(stepId, old?.subSteps ?? [], step.subSteps),
    ];
  };
  return ofSteps(null, saved, edited);
}

export const FIELD_TYPES = {
  text: "Text",
  url: "URL",
  number: "Number",
  boolean: "Yes/no",
  date: "Date",
  file: "File",
  select: "Select",
  records: "Collection records",
  foreignKey: "Link",
  group: "Group",
} as const satisfies Record<FieldType, Message>;

/**
 * A key for a new step, sub-step, field, or group entry: stable once chosen, unique within the
 * workflow.
 */
export function newKey(prefix: "step" | "field" | "row") {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

export function blankField(): DraftField {
  return { id: newKey("field"), label: "", type: "text" };
}

/**
 * The field as `type`: a select starts with one blank option, a group with one blank field and a
 * records or link field with no collection chosen; options and fields go when the type no longer
 * has them.
 */
export function retypeField(field: DraftField, type: FieldType): DraftField {
  const base = {
    id: field.id,
    label: field.label,
    ...(field.description === undefined ? {} : { description: field.description }),
    ...(field.translations === undefined ? {} : { translations: field.translations }),
    ...(field.isDetailOnly === undefined ? {} : { isDetailOnly: field.isDetailOnly }),
  };
  if (type === "select")
    return { ...base, type, options: field.type === "select" ? field.options : [""] };
  if (type === "group")
    return field.type === "group"
      ? field
      : { ...base, type, fields: [blankField()], repeatable: false };
  const collectionId =
    field.type === "records" || field.type === "foreignKey" ? field.collectionId : "";
  if (type === "records" || type === "foreignKey") return { ...base, type, collectionId };
  return { ...base, type };
}

/**
 * The select field with these options: its default goes when it is no longer one of them, and a
 * tone follows its option as it is retyped and goes when it is removed.
 */
export function withOptions(
  field: Extract<DraftField, { type: "select" }>,
  options: ReadonlyArray<string>,
): DraftField {
  const { defaultValue, tones, ...rest } = field;
  const isRetyping = options.length === field.options.length;
  const kept = Object.fromEntries(
    options.flatMap((option, at) => {
      const tone = tones?.[(isRetyping ? (field.options[at] ?? "") : option).trim()];
      return tone === undefined ? [] : [[option.trim(), tone] as const];
    }),
  );
  return {
    ...rest,
    options,
    ...(typeof defaultValue === "string" && options.some((option) => option.trim() === defaultValue)
      ? { defaultValue }
      : {}),
    ...(Object.keys(kept).length === 0 ? {} : { tones: kept }),
  };
}

export function blankStep(): DraftStep {
  return {
    id: newKey("step"),
    name: "",
    instructions: "",
    fields: [],
    subSteps: [],
  };
}

/** Moves the entry at `index` by `delta`, keeping the others in order. */
export function moveEntry<A>(
  entries: ReadonlyArray<A>,
  index: number,
  delta: -1 | 1,
): ReadonlyArray<A> {
  const target = index + delta;
  if (target < 0 || target >= entries.length) return entries;
  const next = [...entries];
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) next.splice(target, 0, moved);
  return next;
}

export function listEntries<A>(list: ReadonlyArray<A>, onChange: (list: ReadonlyArray<A>) => void) {
  return list.map((entry, index) => ({
    entry,
    index,
    first: index === 0,
    last: index === list.length - 1,
    replace: (next: A) => onChange(list.map((other, at) => (at === index ? next : other))),
    move: (delta: -1 | 1) => onChange(moveEntry(list, index, delta)),
    remove: () => onChange(list.filter((_, at) => at !== index)),
  }));
}

/** The steps leading to `id`, itself last; null when it's gone. */
export function stepPath(
  steps: ReadonlyArray<DraftStep>,
  id: string,
): ReadonlyArray<DraftStep> | null {
  for (const step of steps) {
    if (step.id === id) return [step];
    const below = stepPath(step.subSteps, id);
    if (below !== null) return [step, ...below];
  }
  return null;
}

/**
 * The fields the step or sub-step `id` may read as inputs: those of the steps, sub-steps included,
 * under the workflow's steps that come before its own.
 */
export function inputSourcesFor(steps: ReadonlyArray<DraftStep>, id: string) {
  const fieldsOf = (
    step: DraftStep,
    path: string,
  ): ReadonlyArray<{
    readonly input: StepInput;
    readonly label: string;
    readonly field: DraftField;
  }> => [
    ...[...(step.providedInputs ?? []).map(({ field }) => field), ...step.fields].map((field) => ({
      input: { stepId: step.id, fieldId: field.id },
      label: `${path} › ${field.label || "Untitled field"}`,
      field,
    })),
    ...step.subSteps.flatMap((subStep) =>
      fieldsOf(subStep, `${path} › ${subStep.name || "Untitled sub-step"}`),
    ),
  ];
  const own = steps.findIndex((step) => stepPath([step], id) !== null);
  return steps
    .slice(0, Math.max(own, 0))
    .flatMap((step) => fieldsOf(step, step.name || "Untitled step"));
}

/** The steps with the step or sub-step `id` replaced by `update` of it. */
export function updateStep(
  steps: ReadonlyArray<DraftStep>,
  id: string,
  update: (step: DraftStep) => DraftStep,
) {
  const visit = (step: DraftStep): DraftStep =>
    step.id === id ? update(step) : { ...step, subSteps: step.subSteps.map(visit) };
  return steps.map(visit);
}
