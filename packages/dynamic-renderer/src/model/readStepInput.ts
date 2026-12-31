/** Fills what sets a statechart off from what a step of a workflow holds. */
import {
  type Field as StepField,
  type FieldValues,
  groupRows,
  holdsData,
  recordKeys,
} from "@t45/contracts/models/Field";
import type * as Schema from "effect/Schema";

import { toLabel } from "../reading/words.ts";
import type { Field, FieldType } from "./blueprint.ts";

/** A field of a step, with the values of the step that holds its data. */
export type StepSource = { readonly field: StepField; readonly values: FieldValues };

const isSameName = (one: string, other: string) => simplify(one) === simplify(other);
const simplify = (name: string) => name.toLowerCase().replaceAll(/[\s_]+/g, "");
const isNamedAlike = (field: Field, { id, label }: StepField) =>
  [field.name, toLabel(field)].some((name) => isSameName(name, id) || isSameName(name, label));

/** Whether the values of a step's field, or of the one field in its group that does, are such data. */
function fits(type: FieldType, field: StepField): boolean {
  if (field.type === "group") return findFitting(type, field.fields) !== undefined;
  if (type === "string") return ["text", "select", "url", "date"].includes(field.type);
  if (typeof type === "string") return type === field.type;
  if (type.type === "choice") return field.type === "select" || field.type === "text";
  if (type.type === "link")
    return field.type === "records" && field.collectionId === type.collectionId;
  return false;
}
function findFitting(type: FieldType, fields: readonly StepField[]) {
  const [first, ...others] = fields.filter((field) => fits(type, field));
  return others.length === 0 ? first : undefined;
}

/** The data in a field: of each row, if it is a repeatable group, and of each record that it links. */
function readAll(
  type: FieldType,
  { field, values }: StepSource,
  key: string = field.id,
): readonly Schema.Json[] {
  const value = values[key];
  if (field.type === "group") {
    const inner = findFitting(type, field.fields);
    if (inner === undefined) return [];
    return groupRows(field, value).flatMap((row) =>
      readAll(
        type,
        { field: inner, values },
        [key, ...(row === null ? [] : [row]), inner.id].join("."),
      ),
    );
  }
  if (field.type === "records") return recordKeys(value);
  if (value === undefined || !holdsData(value)) return [];
  const isChoice = typeof type !== "string" && type.type === "choice";
  return isChoice && !type.options.some((option) => option === value) ? [] : [value];
}

/**
 * The data for the fields that set a statechart off, by their names: each from the step's input, or
 * else its own field, that is called the same. Files that nothing is called after are those of the
 * only place that has any. `missing` are the fields that the step has nothing for.
 */
export function readStepInput(
  wanted: readonly Field[],
  step: { readonly inputs: readonly StepSource[]; readonly fields: readonly StepSource[] },
) {
  const input: Record<string, Schema.Json> = {};
  const missing: Field[] = [];
  for (const field of wanted) {
    const { type } = field;
    const isList = typeof type !== "string" && type.type === "list";
    const one = isList ? type.of : type;
    const getFitting = (sources: readonly StepSource[]) =>
      sources.filter((source) => fits(one, source.field));
    const [inputs, fields] = [getFitting(step.inputs), getFitting(step.fields)];
    const named = [...inputs, ...fields].filter((source) => isNamedAlike(field, source.field));
    const places = inputs.length > 0 ? inputs : fields;
    const sources = named.length === 0 && one === "file" && places.length === 1 ? places : named;
    const data = sources.map((source) => readAll(one, source)).find(({ length }) => length > 0);
    if (data === undefined || (!isList && data.length > 1)) missing.push(field);
    else input[field.name] = isList ? data : data[0]!;
  }
  return { input, missing };
}
