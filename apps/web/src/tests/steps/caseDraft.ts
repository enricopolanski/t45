import type { FieldValues } from "@t45/contracts/models/Field";
import { FieldValue, type StepView } from "@t45/contracts/resources/Workflows";
import { Schema } from "effect";

import { randomUUID } from "../../lib/utils";
import { api, type ApiSuccess } from "../../rpc/api";

/** The case's input records as changed on the page, not yet saved: by record key. */
export type CaseDraft = {
  readonly edited: Readonly<Record<string, FieldValues>>;
  readonly removed: ReadonlySet<string>;
};

const isFieldValue = Schema.is(FieldValue);

export const EMPTY_DRAFT: CaseDraft = { edited: {}, removed: new Set() };

export const countChanges = (draft: CaseDraft) =>
  Object.keys(draft.edited).filter((key) => !draft.removed.has(key)).length + draft.removed.size;

type Collection = NonNullable<StepView["inputs"][number]["collection"]>;

/** Files belong to the record they were uploaded for, so copies go without them. */
const withoutFiles = (collection: Collection, values: FieldValues): FieldValues => {
  const fileFields = new Set(
    collection.fields
      .filter(
        (field) =>
          field.type === "file" ||
          (field.type === "group" && field.fields.some((inner) => inner.type === "file")),
      )
      .map((field) => field.id),
  );
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => !fileFields.has(key.split(".")[0]!)),
  );
};

export type CaseProject = ApiSuccess<"workflows.listStartableProjects">[number];

/**
 * The projects a case of `view` can be saved to: those the viewer starts tickets in whose first
 * step needs no input the step doesn't read, such as files only the original ticket holds. The
 * step's own project comes first.
 */
export const listCaseProjects = async (view: StepView) =>
  (await api("workflows.listStartableProjects", undefined))
    .filter(({ providedInputs }) =>
      providedInputs.every(
        ({ field, isRequired }) => !isRequired || view.inputs.some(({ key }) => key === field.id),
      ),
    )
    .toSorted((left, right) =>
      left.id === view.ticket.projectId ? -1 : right.id === view.ticket.projectId ? 1 : 0,
    );

/**
 * Saves the case's inputs, with the draft applied, as a new case: a new ticket of `project` taken
 * to the same step, which its workflow must have. The records the step completes one by one always
 * get copies, so cases never share them; other records only when edited. Each step on the way gets
 * the inputs it holds, candidates as associations. What the step itself holds, such as typed values
 * and results, stays behind. Everything is read from the step's own view: an open ticket shows only
 * the step it's in. Resolves to the new case's step.
 */
export const saveCase = async (
  view: StepView,
  draft: CaseDraft,
  title: string,
  project: CaseProject,
): Promise<string> => {
  const id = Math.random().toString(36).slice(2, 8);
  const items = view.calculatedReview?.items;
  // Old key → the new case's key.
  const keys = new Map<string, string>();
  for (const field of view.inputs) {
    if (field.collection === null) continue;
    for (const record of field.records) {
      if (draft.removed.has(record.key)) continue;
      const edited = draft.edited[record.key];
      if (field.key !== items?.fieldId && edited === undefined) {
        keys.set(record.key, record.key);
        continue;
      }
      const key = `test-${id}-${record.key.replace(/^test-([a-z0-9]{6}-)?/, "")}`;
      await api("collections.saveRecord", {
        collectionId: field.collection.id,
        values: {
          ...withoutFiles(field.collection, edited ?? record.values),
          [field.collection.primaryKeyFieldId]: key,
        },
      });
      keys.set(record.key, key);
    }
  }
  // The new case's value of an input: records by their keys in the new case.
  const valueOf = (field: StepView["inputs"][number]) =>
    field.collection === null
      ? field.value
      : field.records.flatMap(({ key }) => keys.get(key) ?? []);
  const values = Object.fromEntries(
    view.inputs.flatMap((field) => {
      const value = valueOf(field);
      return project.providedInputs.some((input) => input.field.id === field.key) &&
        value !== null &&
        isFieldValue(value)
        ? [[field.key, value]]
        : [];
    }),
  );
  let { stepId } = await api("workflows.startTicket", {
    projectId: project.id,
    commandId: randomUUID(),
    title,
    values,
  });
  for (;;) {
    // Looked up while the step is open: a completed step isn't found by its id.
    const step = await api("workflows.getStep", { stepId });
    if (step.step.stepDefinitionId === view.step.stepDefinitionId) return stepId;
    for (const field of view.inputs) {
      if (!step.fields.some(({ key }) => key === field.key)) continue;
      const candidates = items?.candidateInputs.find(({ fieldKey }) => fieldKey === field.key);
      if (candidates === undefined) {
        const value = valueOf(field);
        if (value !== null && isFieldValue(value) && values[field.key] === undefined)
          await api("workflows.setStepField", {
            stepId,
            commandId: randomUUID(),
            fieldKey: field.key,
            value,
          });
        continue;
      }
      for (const { recordKey, sourceRecordKeys } of candidates.candidates) {
        const key = keys.get(recordKey);
        const linked = sourceRecordKeys.flatMap((source) => keys.get(source) ?? []);
        if (key === undefined || linked.length === 0) continue;
        await api("workflows.setRecordAssociation", {
          stepId,
          commandId: randomUUID(),
          fieldKey: field.key,
          recordKey: key,
          sourceRecordKeys: linked,
        });
      }
    }
    await api("workflows.markStepDone", { stepId, commandId: randomUUID() });
    // The step it went on to: it's only named back when it's a calculation the actor may do.
    const next = (await api("workflows.getTicket", { ticketId: step.ticket.id })).steps.find(
      ({ status }) => status.type === "working",
    );
    if (next === undefined) throw new Error(`The new case ended before ${view.definition.name}.`);
    stepId = next.id;
  }
};
