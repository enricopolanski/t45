import { type ReactNode, useState } from "react";

import {
  type BlueprintMessage,
  type Field,
  type FieldType,
  getFields,
} from "../model/blueprint.ts";
import { toLabel, toWords } from "./words.ts";
import { type Entries, getEntries, getItems, readEntries } from "../run/entries.ts";

function Box({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <fieldset className="grid gap-1.5 rounded border p-1.5" style={{ borderColor: "#dde3ea" }}>
      <legend className="px-1">{label}</legend>
      {children}
    </fieldset>
  );
}

function Entry({
  label,
  type,
  entry,
  onChange,
}: {
  readonly label: string;
  readonly type: FieldType;
  readonly entry: unknown;
  readonly onChange: (entry: unknown) => void;
}) {
  if (type === "boolean")
    return (
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={entry === true}
          onChange={({ target }) => onChange(target.checked)}
        />
        {label}
      </label>
    );
  if (typeof type === "string" || type.type === "link")
    return (
      <label className="grid grid-cols-[6rem_1fr] items-center gap-2">
        {label}
        <input
          type={type === "number" || type === "date" ? type : "text"}
          step="any"
          className="min-w-0 rounded border px-2 py-0.5"
          style={{ borderColor: "#cbd2d9", background: "#fff" }}
          value={typeof entry === "string" ? entry : ""}
          onChange={({ target }) => onChange(target.value)}
        />
      </label>
    );
  if (type.type === "choice")
    return (
      <label className="grid grid-cols-[6rem_1fr] items-center gap-2">
        {label}
        <select
          className="min-w-0 rounded border px-2 py-0.5"
          style={{ borderColor: "#cbd2d9", background: "#fff" }}
          required
          value={typeof entry === "string" ? entry : ""}
          onChange={({ target }) => onChange(target.value)}
        >
          <option value="" />
          {type.options.map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      </label>
    );
  if (type.type === "group")
    return (
      <Box label={label}>
        <FieldEntries fields={type.fields} entries={getEntries(entry)} onChange={onChange} />
      </Box>
    );
  const items = getItems(entry);
  return (
    <Box label={label}>
      {items.map((item, index) => (
        <div key={index} className="grid grid-cols-[1fr_auto] items-start gap-1">
          <Entry
            label={`${index + 1}.`}
            type={type.of}
            entry={item}
            onChange={(item) => onChange(items.with(index, item))}
          />
          <button
            type="button"
            aria-label={`Remove ${label} ${index + 1}`}
            className="px-1"
            style={{ color: "#7b8794" }}
            onClick={() => onChange(items.toSpliced(index, 1))}
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        className="rounded px-1 text-left hover:bg-[#eef2f6]"
        style={{ color: "#7b8794", fontSize: 12 }}
        onClick={() => onChange([...items, undefined])}
      >
        + one more
      </button>
    </Box>
  );
}

function FieldEntries({
  fields,
  entries,
  onChange,
}: {
  readonly fields: readonly Field[];
  readonly entries: Entries;
  readonly onChange: (entries: Entries) => void;
}) {
  return fields.map((field) => (
    <Entry
      key={field.name}
      label={toLabel(field)}
      type={field.type}
      entry={entries[field.name]}
      onChange={(entry) => onChange({ ...entries, [field.name]: entry })}
    />
  ));
}

/** Sends a message with the data someone fills in. */
export function EntryForm({
  message,
  text = toWords(message.name),
  tone,
  onSend,
}: {
  readonly message: BlueprintMessage;
  readonly text?: string | undefined;
  readonly tone: { readonly background: string; readonly color: string };
  /** Answers why the message was refused, if it was. */
  readonly onSend: (payload: unknown) => Promise<string | undefined> | void;
}) {
  const [entries, setEntries] = useState<Entries>({});
  const [refusal, setRefusal] = useState<string>();
  const fields = getFields(message.payload);
  const hasFields = fields.length > 0;
  return (
    <form
      className={`grid gap-1.5 rounded ${hasFields ? "border p-2" : ""}`}
      style={{ borderColor: "#cbd2d9", background: hasFields ? "#fff" : undefined }}
      // What is typed here changes nothing in the drawing, which may be watched for unsaved words.
      onInput={(event) => event.stopPropagation()}
      onSubmit={async (event) => {
        event.preventDefault();
        setRefusal((await onSend(readEntries(message.payload, entries))) ?? undefined);
      }}
    >
      <FieldEntries fields={fields} entries={entries} onChange={setEntries} />
      <button type="submit" className="rounded px-2 py-1 text-left" style={tone}>
        {text}
      </button>
      {refusal === undefined ? null : <p style={{ color: "#b3432f" }}>{refusal}</p>}
    </form>
  );
}
