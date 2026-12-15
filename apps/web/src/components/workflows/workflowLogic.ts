import type { Message } from "~/i18n/locale";
import { Chart, transitionsOf } from "@t45/contracts/models/Chart";
import {
  linearWorkflow,
  type StepDefinitionEncoded,
  type StepInput,
  Steps,
  type WorkflowDefinition,
} from "@t45/contracts/models/Workflow";
import {
  addStep,
  findWorkflowProblem,
  isReservedEvent,
  moveStep,
  removeStep,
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

/** The draft with these steps: its chart adds, removes and moves what they do, the rest kept. */
export const withSteps = (
  draft: EditedWorkflow,
  steps: ReadonlyArray<DraftStep>,
): EditedWorkflow => {
  const views = flatViews(steps);
  let { chart } = draft;
  for (const { id } of draft.views)
    if (!views.some((view) => view.id === id)) chart = removeStep(chart, id) ?? chart;
  const place = (siblings: ReadonlyArray<DraftStep>, parentId: string | null) =>
    siblings.forEach(({ id, subSteps }, index) => {
      const placed = viewStates(chart).filter((state) => state.parentId === parentId);
      if (placed[index]?.viewId !== id)
        chart = moveStep(chart, id, index) ?? addStep(chart, parentId, index, id) ?? chart;
      place(subSteps, id);
    });
  place(steps, null);
  return { ...draft, chart, views };
};

/** Why tickets couldn't follow the draft, or null when they can. */
export const draftProblem = ({ chart, events, views }: EditedWorkflow) =>
  findWorkflowProblem(
    chart,
    events,
    views.map(({ id }) => id),
  );

/** The draft as it's saved: its names trimmed, its views in its steps' order. */
export const savedDraft = (draft: EditedWorkflow): WorkflowDefinition => ({
  chart: draft.chart,
  events: cleanEvents(draft.events),
  views: linearWorkflow(cleanSteps(draftSteps(draft))).views,
});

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
