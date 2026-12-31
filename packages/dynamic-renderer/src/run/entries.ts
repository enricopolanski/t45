import {
  type Field,
  type FieldType,
  getFields,
  hasNamedFields,
  type Payload,
} from "../model/blueprint.ts";
import { toLabel } from "../reading/words.ts";

/** What someone typed for each field: the text of a number, a list of such entries, or a group's by name. */
export type Entries = Readonly<Record<string, unknown>>;

const isEntries = (entry: unknown): entry is Entries =>
  typeof entry === "object" && entry !== null && !Array.isArray(entry);
export const getItems = (entry: unknown): readonly unknown[] => (Array.isArray(entry) ? entry : []);
export const getEntries = (entry: unknown): Entries => (isEntries(entry) ? entry : {});

function readEntry(type: FieldType, entry: unknown): unknown {
  if (type === "number") return Number(entry) || 0;
  if (type === "boolean") return entry === true;
  if (type === "unknown") {
    if (typeof entry !== "string") return entry ?? "";
    try {
      return JSON.parse(entry) as unknown;
    } catch {
      return entry;
    }
  }
  if (typeof type === "string") return entry ?? "";
  // A record that isn't there yet, instead of the key of one that is.
  if (type.type === "link")
    return type.orNew && isEntries(entry) ? readEntry(type.orNew, entry) : (entry ?? "");
  if (type.type === "choice") return entry ?? type.options[0] ?? "";
  if (type.type === "list") return getItems(entry).map((item) => readEntry(type.of, item));
  return readFields(type.fields, getEntries(entry));
}

/** The values the entries stand for, with blanks for what nobody filled in. */
export const readFields = (fields: readonly Field[], entries: Entries = {}) =>
  Object.fromEntries(fields.map(({ name, type }) => [name, readEntry(type, entries[name])]));

/** The entries that stand for a value, for someone to go on from. */
function fillEntry(type: FieldType, value: unknown): unknown {
  if (type === "number") return typeof value === "number" ? String(value) : undefined;
  if (typeof type === "string" || type.type === "choice") return value;
  if (type.type === "link")
    return type.orNew && isEntries(value) ? fillEntry(type.orNew, value) : value;
  if (type.type === "list") return getItems(value).map((item) => fillEntry(type.of, item));
  return fillFields(type.fields, getEntries(value));
}
export const fillFields = (fields: readonly Field[], values: Entries): Entries =>
  Object.fromEntries(
    fields.flatMap(({ name, type }) =>
      name in values ? [[name, fillEntry(type, values[name])]] : [],
    ),
  );

export function readEntries(payload: Payload, entries: Entries): unknown {
  const fields = getFields(payload);
  if (fields.length === 0) return undefined;
  const values = readFields(fields, entries);
  return hasNamedFields(payload) ? values : values[fields[0]!.name];
}

/** A value in words, for whoever follows a run. */
export function describeValue(type: FieldType, value: unknown): string {
  if (type === "boolean") return value ? "yes" : "no";
  if (typeof type === "object" && type.type === "link" && type.orNew && isEntries(value))
    return describeValue(type.orNew, value);
  if (typeof type === "string" || type.type === "choice" || type.type === "link") {
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return text === "" ? "nothing yet" : text;
  }
  if (type.type === "list") {
    const items = getItems(value).map((item) => describeValue(type.of, item));
    return items.length === 0 ? "nothing yet" : items.join("; ");
  }
  const values = getEntries(value);
  return type.fields
    .map((field) => `${toLabel(field)} ${describeValue(field.type, values[field.name])}`)
    .join(", ");
}
