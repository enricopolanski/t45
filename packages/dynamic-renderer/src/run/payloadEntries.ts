import type { Field, FieldType, Payload } from "../model/blueprint.ts";

/** What someone typed for a payload: text that `readEntry` turns into the field's type. */
export type Entries = Readonly<Record<string, unknown>>;

const emptyEntries = { string: "", number: 0, boolean: false, unknown: "" } satisfies Record<
  FieldType,
  unknown
>;

function readEntry({ name, type }: Field, entries: Entries): unknown {
  const entry = entries[name] ?? emptyEntries[type];
  if (type === "number") return Number(entry) || 0;
  if (type !== "unknown" || typeof entry !== "string") return entry;
  try {
    return JSON.parse(entry) as unknown;
  } catch {
    return entry;
  }
}

/** The payload the entries stand for, with blanks for what nobody filled in. */
export function readPayloadEntries(payload: Payload, entries: Entries): unknown {
  if (typeof payload === "string") return readEntry({ name: "value", type: payload }, entries);
  if (payload.length === 0) return undefined;
  return Object.fromEntries(payload.map((field) => [field.name, readEntry(field, entries)]));
}
