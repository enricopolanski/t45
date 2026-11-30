import { type Field, type FieldValues, groupRows, holdsData } from "./Field.ts";
import type { CalculatorItems } from "./StepCalculator.ts";

const topLevel = (key: string) => key.split(".", 1)[0]!;

/**
 * The record's values, with each field people entered on the step replacing the record's whole
 * field, and each entry of a repeatable group of `fields` holding its fields' defaults where blank.
 */
export const withItemEdits = (
  fields: ReadonlyArray<Field>,
  record: FieldValues,
  edits: FieldValues | undefined,
): FieldValues => {
  const entered = new Set(Object.keys(edits ?? {}).map(topLevel));
  const values: FieldValues = {
    ...Object.fromEntries(Object.entries(record).filter(([key]) => !entered.has(topLevel(key)))),
    ...edits,
  };
  const defaults = fields.flatMap((field) =>
    field.type === "group" && field.repeatable
      ? groupRows(field, values[field.id]).flatMap((row) =>
          field.fields.flatMap((inner) => {
            const key = `${field.id}.${row}.${inner.id}`;
            return inner.type !== "group" &&
              inner.type !== "records" &&
              inner.type !== "foreignKey" &&
              inner.defaultValue !== undefined &&
              !holdsData(values[key])
              ? [[key, inner.defaultValue] as const]
              : [];
          }),
        )
      : [],
  );
  return defaults.length === 0 ? values : { ...values, ...Object.fromEntries(defaults) };
};

/**
 * The labels of the values a record still lacks: each field that isn't optional, a repeatable
 * group needing a row and each row's fields that aren't optional.
 */
const missingItemValues = (
  fields: ReadonlyArray<Field>,
  optional: ReadonlyArray<string>,
  values: FieldValues,
): ReadonlyArray<string> => {
  const missing = new Set<string>();
  const visit = (list: ReadonlyArray<Field>, path: string, prefix: string) => {
    for (const field of list) {
      const definition = path ? `${path}.${field.id}` : field.id;
      if (optional.includes(definition)) continue;
      const key = prefix ? `${prefix}.${field.id}` : field.id;
      if (field.type !== "group") {
        if (!holdsData(values[key])) missing.add(field.label);
        continue;
      }
      const rows = groupRows(field, values[key]);
      if (rows.length === 0) missing.add(field.label);
      for (const row of rows) visit(field.fields, definition, row === null ? key : `${key}.${row}`);
    }
  };
  visit(fields, "", "");
  return [...missing];
};

export type ItemStatus = "ready" | "missing" | "excluded";

/** Where a record of the items input stands: complete, still missing values, or left out. */
export const itemStatus = (
  config: CalculatorItems,
  fields: ReadonlyArray<Field>,
  values: FieldValues,
  isExcluded: boolean,
): { readonly status: ItemStatus; readonly missing: ReadonlyArray<string> } => {
  if (isExcluded) return { status: "excluded", missing: [] };
  const missing = missingItemValues(
    config.fields.flatMap((id) => fields.filter((field) => field.id === id)),
    config.optional ?? [],
    values,
  );
  return { status: missing.length === 0 ? "ready" : "missing", missing };
};
