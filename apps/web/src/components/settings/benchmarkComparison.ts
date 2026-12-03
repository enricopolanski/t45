import type { ResultCheck } from "@t45/contracts/models/Benchmark";
import type { Field } from "@t45/contracts/models/Field";
import type { Translate } from "~/i18n/locale";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

type Comparison = NonNullable<(typeof ResultCheck.Type)["comparison"]>;
type Value = Schema.Json | undefined;
const decodeValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** Older attempts wrote two JSON values in the detail string. Try only separators outside a value. */
export function readLegacyComparison(detail: string): Comparison | undefined {
  if (!detail.startsWith("Expected ") || !detail.endsWith(".")) return undefined;
  const text = detail.slice("Expected ".length, -1);
  const separator = ". Received ";
  const read = (part: string) =>
    part === "no value" ? ({ _tag: "Some", value: undefined } as const) : decodeValue(part);
  for (
    let split = text.indexOf(separator);
    split !== -1;
    split = text.indexOf(separator, split + 1)
  ) {
    const expected = read(text.slice(0, split));
    if (expected._tag !== "Some") continue;
    const actual = read(text.slice(split + separator.length));
    if (actual._tag !== "Some") continue;
    return {
      ...(expected.value === undefined ? {} : { expected: expected.value }),
      ...(actual.value === undefined ? {} : { actual: actual.value }),
    };
  }
  return undefined;
}

interface Row {
  readonly id: string;
  readonly label: string;
  readonly context: ReadonlyArray<string>;
  readonly entry: { readonly id: string; readonly label: string } | undefined;
  readonly expected: Value;
  readonly actual: Value;
  readonly field: Field | undefined;
  readonly isDifferent: boolean;
}

const isArray = (value: Value): value is ReadonlyArray<Schema.Json> => Array.isArray(value);
const isObject = (value: Value): value is Readonly<Record<string, Schema.Json>> =>
  value !== null && typeof value === "object" && !isArray(value);

function indexEntries(entries: ReadonlyArray<Value>, keyOf: (value: Value) => Value) {
  const byKey = new Map<string, Value>();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (typeof key !== "string" || key.trim() === "" || byKey.has(key)) return undefined;
    byKey.set(key, entry);
  }
  return byKey;
}

/** Use unique group labels as keys. Plain string lists need a shared value to align by value. */
function matchEntries(
  expected: ReadonlyArray<Value>,
  actual: ReadonlyArray<Value>,
  field: Field | undefined,
) {
  const group = field?.type === "group" ? field : undefined;
  const configured = group?.recordReview?.recordKeyFieldId;
  const labelField = configured ?? group?.fields.find(({ type }) => type === "text")?.id;
  const keyOf = (value: Value) =>
    isObject(value) && labelField !== undefined ? value[labelField] : value;
  const left = indexEntries(expected, keyOf);
  const right = indexEntries(actual, keyOf);
  if (
    left === undefined ||
    right === undefined ||
    (labelField === undefined &&
      left.size > 0 &&
      right.size > 0 &&
      ![...left.keys()].some((key) => right.has(key)))
  )
    return undefined;
  return { left, right, labelField };
}

export function compareOutputs(
  comparison: Comparison,
  label: string,
  t: Translate,
  recordTitles: ReadonlyMap<string, string>,
) {
  const rows: Row[] = [];
  const titleOf = (key: string) => recordTitles.get(key) ?? key;
  const visit = (
    expected: Value,
    actual: Value,
    label: string,
    context: ReadonlyArray<string>,
    field: Field | undefined,
    fields: ReadonlyArray<Field> = [],
    entry?: Row["entry"],
  ) => {
    const children = field?.type === "group" ? field.fields : fields;
    if (
      (isArray(expected) || expected === undefined) &&
      (isArray(actual) || actual === undefined)
    ) {
      const left = expected ?? [];
      const right = actual ?? [];
      const pairs = matchEntries(left, right, field);
      if (pairs !== undefined && (left.length > 0 || right.length > 0)) {
        const { left, right, labelField } = pairs;
        const withoutKey = children.filter(({ id }) => id !== labelField);
        const getEntryValue = (value: Value, title: string) => {
          if (!isObject(value)) return value === undefined ? undefined : title;
          if (labelField === undefined) return value;
          const { [labelField]: _label, ...properties } = value;
          return properties;
        };
        for (const key of new Set([...left.keys(), ...right.keys()])) {
          const a = left.get(key);
          const b = right.get(key);
          const title = titleOf(key);
          const item =
            context.length === 0 && (isObject(a) || isObject(b))
              ? { id: key, label: title }
              : entry;
          visit(
            getEntryValue(a, title),
            getEntryValue(b, title),
            title,
            [...context, label],
            undefined,
            withoutKey,
            item,
          );
        }
        const leftOrder = [...left.keys()].filter((key) => right.has(key));
        const rightOrder = [...right.keys()].filter((key) => left.has(key));
        if (!Equal.equals(leftOrder, rightOrder))
          rows.push({
            id: String(rows.length),
            label: t("Entry order"),
            context: [...context, label],
            entry,
            expected: leftOrder.map(titleOf),
            actual: rightOrder.map(titleOf),
            field: undefined,
            isDifferent: true,
          });
        return;
      }
      const length = Math.max(left.length, right.length);
      if (length > 0) {
        for (let i = 0; i < length; i++) {
          const itemLabel = t("Entry {0}", i + 1);
          const item =
            context.length === 0 && (isObject(left[i]) || isObject(right[i]))
              ? { id: String(i), label: itemLabel }
              : entry;
          visit(left[i], right[i], itemLabel, [...context, label], undefined, children, item);
        }
        return;
      }
    }
    if (
      (isObject(expected) || expected === undefined) &&
      (isObject(actual) || actual === undefined)
    ) {
      const keys = new Set([...Object.keys(expected ?? {}), ...Object.keys(actual ?? {})]);
      if (keys.size > 0) {
        for (const key of new Set([...children.map(({ id }) => id), ...keys])) {
          if (!keys.has(key)) continue;
          const child = children.find(({ id }) => id === key);
          visit(
            expected?.[key],
            actual?.[key],
            child?.label ?? key,
            [...context, label],
            child,
            [],
            entry,
          );
        }
        return;
      }
    }
    rows.push({
      id: String(rows.length),
      label,
      context,
      entry,
      expected,
      actual,
      field,
      isDifferent: !Equal.equals(expected, actual),
    });
  };
  visit(comparison.expected, comparison.actual, label, [], comparison.field, comparison.fields);
  return rows;
}
