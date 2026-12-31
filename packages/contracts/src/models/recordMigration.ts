/**
 * Carries what a record holds over to other fields: values stay as they are where they fit, turn
 * into what the new field takes where that says the same, and are lost otherwise.
 */
import type * as Schema from "effect/Schema";

import {
  type Field,
  fieldValueProblem,
  type FieldValues,
  groupRows,
  type GroupField,
} from "./Field.ts";

type Value = Schema.Json;
type SimpleField = Exclude<Field, GroupField>;

/** Something a record held that its new fields have no place for. */
export interface Loss {
  /** The names of the field and the groups around it. */
  readonly label: string;
  readonly value: string;
}

/** The row that a single value or group becomes when there can be several of it. */
const ONLY_ROW = "row-first";

/** The one field that each row of a list has, such as the list of a supplier's notes. */
const getItemField = (field: Field) =>
  field.type === "group" && field.repeatable && field.fields.length === 1
    ? field.fields[0]
    : undefined;

const readNumber = (text: string) =>
  /^[-+]?\d+(\.\d+)?$/u.test(text.trim()) ? Number(text) : undefined;
const readBoolean = (text: string) =>
  ({ yes: true, true: true, no: false, false: false })[text.trim().toLowerCase()];

/** The value as another kind of field takes it, or undefined when that would say something else. */
function convert(from: SimpleField, to: SimpleField, value: Value): Value | undefined {
  // A file is held by its id, which says nothing as a text.
  if ((from.type === "file" || to.type === "file") && from.type !== to.type) return undefined;
  if (fieldValueProblem(to, to.id, value) === null) return value;
  if (to.type === "select" && to.isMultiple === true)
    return to.options.includes(String(value)) ? [String(value)] : undefined;
  if (Array.isArray(value)) return value.length === 1 ? convert(from, to, value[0]!) : undefined;
  if (typeof value === "string") {
    if (to.type === "number") return readNumber(value);
    if (to.type === "boolean") return readBoolean(value);
    if (to.type === "select")
      return to.options.find((option) => option.toLowerCase() === value.trim().toLowerCase());
  }
  if (to.type === "text" && typeof value === "number") return String(value);
  if (to.type === "text" && typeof value === "boolean") return value ? "yes" : "no";
  return undefined;
}

export function migrateValues(
  before: ReadonlyArray<Field>,
  after: ReadonlyArray<Field>,
  values: FieldValues,
): { readonly values: FieldValues; readonly losses: ReadonlyArray<Loss> } {
  const next: Record<string, Value> = {};
  const losses: Array<Loss> = [];
  const join = (...parts: ReadonlyArray<string | null>) =>
    parts.filter((part) => part !== null && part !== "").join(".");
  const holds = (within: Readonly<Record<string, Value>>, path: string) =>
    Object.keys(within).some((key) => key === path || key.startsWith(`${path}.`));

  function lose(field: Field, path: string, around: string) {
    const label = around === "" ? field.label : `${around} › ${field.label}`;
    if (field.type !== "group") {
      const value = values[path];
      if (value !== undefined)
        losses.push({ label, value: Array.isArray(value) ? value.join(", ") : String(value) });
      return;
    }
    for (const row of groupRows(field, values[path]))
      for (const inner of field.fields) lose(inner, join(path, row, inner.id), label);
  }

  function moveFields(
    from: ReadonlyArray<Field>,
    to: ReadonlyArray<Field>,
    oldPath: string,
    newPath: string,
    around: string,
  ) {
    for (const field of from) {
      const path = join(oldPath, field.id);
      const target = to.find(({ id }) => id === field.id);
      if (target === undefined) lose(field, path, around);
      else move(field, target, path, join(newPath, target.id), around);
    }
  }

  function move(from: Field, to: Field, oldPath: string, newPath: string, around: string) {
    if (!holds(values, oldPath)) return;
    if (from.type === "group" && to.type === "group") {
      const label = around === "" ? to.label : `${around} › ${to.label}`;
      const rows = groupRows(from, values[oldPath]);
      const kept = to.repeatable ? rows : rows.slice(0, 1);
      if (to.repeatable) next[newPath] = kept.map((row) => row ?? ONLY_ROW);
      for (const row of kept)
        moveFields(
          from.fields,
          to.fields,
          join(oldPath, row),
          join(newPath, to.repeatable ? (row ?? ONLY_ROW) : null),
          label,
        );
      for (const row of rows.slice(kept.length))
        for (const inner of from.fields) lose(inner, join(oldPath, row, inner.id), label);
      return;
    }
    const item = getItemField(to);
    if (from.type !== "group" && item !== undefined) {
      const path = join(newPath, ONLY_ROW, item.id);
      move(from, item, oldPath, path, around);
      if (holds(next, path)) next[newPath] = [ONLY_ROW];
      return;
    }
    const oldItem = getItemField(from);
    if (oldItem !== undefined) {
      const [first, ...others] = groupRows(from, values[oldPath]);
      if (first !== undefined) move(oldItem, to, join(oldPath, first, oldItem.id), newPath, around);
      // People know the list by its name, not what is in it.
      const named = { ...oldItem, label: from.label };
      for (const row of others) lose(named, join(oldPath, row, oldItem.id), around);
      return;
    }
    if (from.type === "group" || to.type === "group") return lose(from, oldPath, around);
    const value = values[oldPath]!;
    // Of several choices, those that are still there stay.
    if (Array.isArray(value) && to.type === "select" && to.isMultiple === true) {
      const kept = value.filter((option) => to.options.includes(String(option)));
      if (kept.length > 0) next[newPath] = kept;
      for (const option of value)
        if (!kept.includes(option))
          losses.push({
            label: around === "" ? from.label : `${around} › ${from.label}`,
            value: String(option),
          });
      return;
    }
    const converted = convert(from, to, value);
    if (converted === undefined) lose(from, oldPath, around);
    else next[newPath] = converted;
  }

  moveFields(before, after, "", "", "");
  return { values: next, losses };
}
