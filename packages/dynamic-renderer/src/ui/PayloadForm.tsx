import type { Field, FieldType, Payload } from "../model/blueprint.ts";
import { Checkbox, Labeled, TextInput } from "./controls.tsx";

/** What someone typed for a payload: text that `readEntry` turns into the field's type. */
export type Entries = Readonly<Record<string, unknown>>;

const emptyEntries = { string: "", number: 0, boolean: false, unknown: "" } satisfies Record<
  FieldType,
  unknown
>;

const toFields = (payload: Payload): readonly Field[] =>
  typeof payload === "string" ? [{ name: "value", type: payload }] : payload;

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
  const fields = toFields(payload);
  if (typeof payload === "string") return readEntry(fields[0]!, entries);
  if (fields.length === 0) return undefined;
  return readFieldEntries(fields, entries);
}

export const readFieldEntries = (fields: readonly Field[], entries: Entries) =>
  Object.fromEntries(fields.map((field) => [field.name, readEntry(field, entries)]));

export function PayloadForm({
  payload,
  entries,
  onChange,
}: {
  readonly payload: Payload;
  readonly entries: Entries;
  readonly onChange: (entries: Entries) => void;
}) {
  return toFields(payload).map(({ name, type }) => {
    const entry = entries[name] ?? emptyEntries[type];
    const change = (entry: unknown) => onChange({ ...entries, [name]: entry });
    if (type === "boolean")
      return <Checkbox key={name} label={name} isChecked={entry === true} onCheck={change} />;
    return (
      <Labeled key={name} label={name}>
        <TextInput
          type={type === "number" ? "number" : "text"}
          step="any"
          isCode={type === "unknown"}
          placeholder={type === "unknown" ? "JSON" : undefined}
          value={typeof entry === "string" ? entry : JSON.stringify(entry)}
          onChange={({ target }) => change(target.value)}
        />
      </Labeled>
    );
  });
}
